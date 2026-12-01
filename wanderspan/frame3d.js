/* frame3d.js: linear-elastic 3D frame + truss solver (direct stiffness method).
 *
 * 6 DOF per node (ux, uy, uz, rx, ry, rz); Y is up. Frame elements carry axial force, torsion and
 * bending about both local axes; truss elements carry axial force only. The global stiffness matrix
 * is stored in skyline (profile) form and factorized with Cholesky, so cost grows with
 * (equations x bandwidth^2) rather than equations^3. Number nodes level by level to keep the band small.
 *
 * Mirrors src/structure_evolver/solvers/frame3d.py (tests/test_frame3d_parity.py keeps them equal).
 */
"use strict";
var Frame3D = (function () {
  const PIVOT_TOL = 1e-12;

  /** Local axes. ex along the member. Non-vertical members: ey is the component of global +Y normal
   * to ex (so "strong-axis" bending, about local z, is in the vertical plane). Vertical members:
   * ey is the component of global +X normal to ex. ez = ex x ey. Returns R (rows ex, ey, ez). */
  function localAxes(dx, dy, dz, L) {
    const ex = [dx / L, dy / L, dz / L];
    let ref = Math.abs(ex[1]) > 0.999 ? [1, 0, 0] : [0, 1, 0];
    const d = ref[0] * ex[0] + ref[1] * ex[1] + ref[2] * ex[2];
    let ey = [ref[0] - d * ex[0], ref[1] - d * ex[1], ref[2] - d * ex[2]];
    const n = Math.hypot(ey[0], ey[1], ey[2]);
    ey = [ey[0] / n, ey[1] / n, ey[2] / n];
    const ez = [ex[1] * ey[2] - ex[2] * ey[1], ex[2] * ey[0] - ex[0] * ey[2], ex[0] * ey[1] - ex[1] * ey[0]];
    return [ex[0], ex[1], ex[2], ey[0], ey[1], ey[2], ez[0], ez[1], ez[2]];
  }

  /** 12x12 local stiffness (row-major Float64Array). */
  function localStiffness(e, L) {
    const k = new Float64Array(144);
    const set = (i, j, v) => { k[i * 12 + j] = v; k[j * 12 + i] = v; };
    const EA = (e.E * e.A) / L;
    set(0, 0, EA); set(6, 6, EA); set(0, 6, -EA);
    if (e.truss) return k;
    const L2 = L * L, L3 = L2 * L;
    const z = e.E * e.Iz, y = e.E * e.Iy, GJ = (e.G * e.J) / L;
    // bending in local x-y plane (about z): v, rz
    set(1, 1, (12 * z) / L3); set(1, 5, (6 * z) / L2); set(1, 7, (-12 * z) / L3); set(1, 11, (6 * z) / L2);
    set(5, 5, (4 * z) / L); set(5, 7, (-6 * z) / L2); set(5, 11, (2 * z) / L);
    set(7, 7, (12 * z) / L3); set(7, 11, (-6 * z) / L2); set(11, 11, (4 * z) / L);
    // bending in local x-z plane (about y): w, ry
    set(2, 2, (12 * y) / L3); set(2, 4, (-6 * y) / L2); set(2, 8, (-12 * y) / L3); set(2, 10, (-6 * y) / L2);
    set(4, 4, (4 * y) / L); set(4, 8, (6 * y) / L2); set(4, 10, (2 * y) / L);
    set(8, 8, (12 * y) / L3); set(8, 10, (6 * y) / L2); set(10, 10, (4 * y) / L);
    // torsion
    set(3, 3, GJ); set(9, 9, GJ); set(3, 9, -GJ);
    return k;
  }

  /** Global element stiffness ke = T^T k T, with T = blockdiag(R, R, R, R). */
  function globalStiffness(k, R) {
    const kt = new Float64Array(144); // k * T
    for (let i = 0; i < 12; i++)
      for (let b = 0; b < 4; b++)
        for (let c = 0; c < 3; c++) {
          let s = 0;
          for (let r = 0; r < 3; r++) s += k[i * 12 + b * 3 + r] * R[r * 3 + c];
          kt[i * 12 + b * 3 + c] = s;
        }
    const ke = new Float64Array(144); // T^T * kt
    for (let b = 0; b < 4; b++)
      for (let c = 0; c < 3; c++)
        for (let j = 0; j < 12; j++) {
          let s = 0;
          for (let r = 0; r < 3; r++) s += R[r * 3 + c] * kt[(b * 3 + r) * 12 + j];
          ke[(b * 3 + c) * 12 + j] = s;
        }
    return ke;
  }

  /** Equivalent nodal loads (local) of a uniform load w [N/m] acting in global -Y. */
  function udlLocal(w, R, L) {
    const qx = -w * R[1], qy = -w * R[4], qz = -w * R[7];
    const f = new Float64Array(12);
    f[0] = (qx * L) / 2; f[6] = (qx * L) / 2;
    f[1] = (qy * L) / 2; f[7] = (qy * L) / 2; f[5] = (qy * L * L) / 12; f[11] = (-qy * L * L) / 12;
    f[2] = (qz * L) / 2; f[8] = (qz * L) / 2; f[4] = (-qz * L * L) / 12; f[10] = (qz * L * L) / 12;
    return { f, qy, qz };
  }

  /**
   * Analyze.
   * model: { nodes: Float64Array(3N), fixed: Uint8Array(6N), elems: [{a, b, truss, E, G, A, Iy, Iz, J, w}] }
   *   w: uniform load [N/m] in global -Y applied along the element (gravity on beams), in every case.
   * cases: [Float64Array(6N)] nodal loads (forces N, moments N m).
   * opts.modes: if true, also compute the fundamental mode using opts.mass: Float64Array(6N) lumped mass [kg].
   * Returns null (with .failNode) for a mechanism, else {disp: [Float64Array(6N)], forces: [Float64Array(12M)],
   *   L: Float64Array(M), mode?: {omega, period, shape}}.
   */
  function solve(model, cases, opts) {
    opts = opts || {};
    solve.failNode = -1;
    const N = model.nodes.length / 3, M = model.elems.length, X = model.nodes;
    // equation numbers
    // Rotations of nodes with no frame element have no stiffness at all: hold them (pure truss joints).
    const hasFrame = new Uint8Array(N);
    for (const e of model.elems) if (!e.truss) { hasFrame[e.a] = 1; hasFrame[e.b] = 1; }
    const eq = new Int32Array(6 * N).fill(-1);
    let n = 0;
    for (let i = 0; i < 6 * N; i++) if (!model.fixed[i] && (i % 6 < 3 || hasFrame[(i / 6) | 0])) eq[i] = n++;
    const dofOf = new Int32Array(n);
    for (let i = 0; i < 6 * N; i++) if (eq[i] >= 0) dofOf[eq[i]] = i;

    // element data
    const Ls = new Float64Array(M), Rs = new Array(M), ks = new Array(M), fes = new Array(M);
    const first = new Int32Array(n);
    for (let i = 0; i < n; i++) first[i] = i;
    const edof = new Int32Array(12);
    for (let m = 0; m < M; m++) {
      const e = model.elems[m];
      const dx = X[3 * e.b] - X[3 * e.a], dy = X[3 * e.b + 1] - X[3 * e.a + 1], dz = X[3 * e.b + 2] - X[3 * e.a + 2];
      const L = Math.hypot(dx, dy, dz);
      if (!(L > 1e-9)) return null;
      Ls[m] = L;
      Rs[m] = localAxes(dx, dy, dz, L);
      ks[m] = localStiffness(e, L);
      for (let d = 0; d < 6; d++) { edof[d] = eq[6 * e.a + d]; edof[6 + d] = eq[6 * e.b + d]; }
      let mn = n;
      for (let d = 0; d < 12; d++) if (edof[d] >= 0 && edof[d] < mn) mn = edof[d];
      for (let d = 0; d < 12; d++) if (edof[d] >= 0 && mn < first[edof[d]]) first[edof[d]] = mn;
    }
    // skyline storage
    const start = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) start[i + 1] = start[i] + (i - first[i] + 1);
    const S = new Float64Array(start[n]);
    const at = (i, j) => start[i] + (j - first[i]); // j <= i, j >= first[i]

    // assemble
    const F0 = new Float64Array(6 * N); // equivalent nodal loads from distributed loads
    const g = new Int32Array(12);
    for (let m = 0; m < M; m++) {
      const e = model.elems[m];
      const ke = globalStiffness(ks[m], Rs[m]);
      for (let d = 0; d < 6; d++) { g[d] = 6 * e.a + d; g[6 + d] = 6 * e.b + d; }
      for (let r = 0; r < 12; r++) {
        const I = eq[g[r]];
        if (I < 0) continue;
        for (let c = 0; c < 12; c++) {
          const J = eq[g[c]];
          if (J < 0 || J > I) continue;
          S[at(I, J)] += ke[r * 12 + c];
        }
      }
      if (e.w) {
        const u = udlLocal(e.w, Rs[m], Ls[m]);
        fes[m] = u;
        const R = Rs[m];
        for (let b = 0; b < 4; b++)
          for (let c = 0; c < 3; c++) {
            let s = 0;
            for (let r = 0; r < 3; r++) s += R[r * 3 + c] * u.f[b * 3 + r];
            F0[g[b * 3 + c]] += s;
          }
      }
    }

    // diagonal scaling, then Cholesky in place (skyline)
    const sc = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const d = S[at(i, i)];
      if (!(d > 0)) { solve.failNode = Math.floor(dofOf[i] / 6); return null; }
      sc[i] = 1 / Math.sqrt(d);
    }
    for (let i = 0; i < n; i++) for (let j = first[i]; j <= i; j++) S[at(i, j)] *= sc[i] * sc[j];
    for (let i = 0; i < n; i++) {
      const fi = first[i], si = start[i];
      for (let j = fi; j <= i; j++) {
        const fj = first[j], sj = start[j];
        const k0 = fi > fj ? fi : fj;
        let s = S[si + j - fi];
        for (let k = k0; k < j; k++) s -= S[si + k - fi] * S[sj + k - fj];
        if (j < i) S[si + j - fi] = s / S[sj + j - fj];
        else {
          if (!(s > PIVOT_TOL)) { solve.failNode = Math.floor(dofOf[i] / 6); return null; }
          S[si + i - fi] = Math.sqrt(s);
        }
      }
    }
    const y = new Float64Array(n);
    function backsolve(rhsFull, out) {
      for (let i = 0; i < n; i++) y[i] = rhsFull[dofOf[i]] * sc[i];
      for (let i = 0; i < n; i++) { // L y = b
        const fi = first[i], si = start[i];
        let s = y[i];
        for (let k = fi; k < i; k++) s -= S[si + k - fi] * y[k];
        y[i] = s / S[si + i - fi];
      }
      for (let i = n - 1; i >= 0; i--) { // L^T x = y (column-oriented)
        const fi = first[i], si = start[i];
        y[i] /= S[si + i - fi];
        const yi = y[i];
        for (let k = fi; k < i; k++) y[k] -= S[si + k - fi] * yi;
      }
      out.fill(0);
      for (let i = 0; i < n; i++) out[dofOf[i]] = y[i] * sc[i];
      return out;
    }

    const disp = [], forces = [];
    const rhs = new Float64Array(6 * N);
    for (const Fc of cases) {
      for (let i = 0; i < 6 * N; i++) rhs[i] = Fc[i] + F0[i];
      const U = backsolve(rhs, new Float64Array(6 * N));
      for (let i = 0; i < U.length; i++) if (!isFinite(U[i])) return null;
      disp.push(U);
      forces.push(endForces(model, U, Ls, Rs, ks, fes));
    }
    const out = { disp, forces, L: Ls, R: Rs, fe: fes };
    if (opts.modes && opts.mass) out.mode = fundamentalMode(n, dofOf, backsolve, opts.mass, N, opts.modeStart);
    // Load cases that depend on the mode (e.g. earthquake forces from the period) reuse the factorization.
    if (opts.extraCases) {
      for (const Fc of opts.extraCases(out.mode)) {
        for (let i = 0; i < 6 * N; i++) rhs[i] = Fc[i] + F0[i];
        const U = backsolve(rhs, new Float64Array(6 * N));
        disp.push(U);
        forces.push(endForces(model, U, Ls, Rs, ks, fes));
      }
    }
    return out;
  }

  /** Local end forces per element (12 per element): f = k (T u) - f_equivalent. */
  function endForces(model, U, Ls, Rs, ks, fes) {
    const M = model.elems.length;
    const out = new Float64Array(12 * M);
    const ul = new Float64Array(12);
    for (let m = 0; m < M; m++) {
      const e = model.elems[m], R = Rs[m], k = ks[m];
      for (let b = 0; b < 4; b++) {
        const base = (b < 2 ? 6 * e.a : 6 * e.b) + (b % 2) * 3;
        for (let r = 0; r < 3; r++) ul[b * 3 + r] = R[r * 3] * U[base] + R[r * 3 + 1] * U[base + 1] + R[r * 3 + 2] * U[base + 2];
      }
      for (let i = 0; i < 12; i++) {
        let s = 0;
        for (let j = 0; j < 12; j++) s += k[i * 12 + j] * ul[j];
        if (fes[m]) s -= fes[m].f[i];
        out[12 * m + i] = s;
      }
    }
    return out;
  }

  /** Internal force summary for element m: axial N (tension +), max |Mz|, max |My| along the member, torsion T. */
  function memberActions(f, m, L, fe) {
    const o = 12 * m;
    const N = -f[o];
    const qy = fe ? fe.qy : 0;
    // M_z(x) = -f5 + f1 x + qy x^2 / 2 (sign is irrelevant; magnitudes at ends and at the shear zero)
    const Mz = (x) => -f[o + 5] + f[o + 1] * x + (qy * x * x) / 2;
    let mz = Math.max(Math.abs(Mz(0)), Math.abs(Mz(L)));
    if (qy !== 0) { const xs = -f[o + 1] / qy; if (xs > 0 && xs < L) mz = Math.max(mz, Math.abs(Mz(xs))); }
    const qz = fe ? fe.qz : 0;
    const My = (x) => -f[o + 4] - f[o + 2] * x - (qz * x * x) / 2;
    let my = Math.max(Math.abs(My(0)), Math.abs(My(L)));
    if (qz !== 0) { const xs = -f[o + 2] / qz; if (xs > 0 && xs < L) my = Math.max(my, Math.abs(My(xs))); }
    return { N, Mz: mz, My: my, T: Math.abs(f[o + 3]) };
  }

  /** Fundamental mode by inverse iteration: K x_{k+1} = M x_k. */
  function fundamentalMode(n, dofOf, backsolve, mass, N, start) {
    let x = new Float64Array(6 * N);
    for (let i = 0; i < N; i++) {
      x[6 * i] = start ? start[0] : 1;
      x[6 * i + 2] = start ? start[1] : 0.7;
      x[6 * i + 1] = 0.05;
    }
    let omega2 = 0;
    const Mx = new Float64Array(6 * N), xn = new Float64Array(6 * N);
    for (let it = 0; it < 80; it++) {
      for (let i = 0; i < 6 * N; i++) Mx[i] = mass[i] * x[i];
      backsolve(Mx, xn);
      let num = 0, den = 0;
      for (let i = 0; i < 6 * N; i++) { num += x[i] * Mx[i]; den += xn[i] * mass[i] * x[i]; }
      const w2 = num / den;
      let nrm = 0;
      for (let i = 0; i < 6 * N; i++) nrm += mass[i] * xn[i] * xn[i];
      nrm = Math.sqrt(nrm);
      if (!(nrm > 0)) return null;
      for (let i = 0; i < 6 * N; i++) x[i] = xn[i] / nrm;
      const done = it > 3 && Math.abs(w2 - omega2) <= 1e-7 * w2;
      omega2 = w2;
      if (done) break;
    }
    const omega = Math.sqrt(omega2);
    return { omega, period: (2 * Math.PI) / omega, shape: x };
  }

  return { solve, memberActions, localAxes, localStiffness };
})();
if (typeof module !== "undefined") module.exports = Frame3D;
