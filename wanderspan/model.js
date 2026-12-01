/* model.js: Wanderspan's structural model. Turns a set of cubes (voxels) into a 3D frame, applies loads,
 * sizes members, analyzes, and summarizes the results. No DOM; runs in the page or in a Web Worker.
 *
 * A cube is one structural bay: BAY x BAY in plan, one STOREY tall. Its structural system decides
 * which members it contributes:
 *   frame    moment frame: columns + beams with rigid joints, floor slab. Resists sideways load by bending.
 *   braced   frame + steel X-braces in every side face. Resists sideways load by axial force (much stiffer).
 *   core     frame + reinforced-concrete walls on every side face (stair/elevator cores).
 *   lattice  open braced lattice, no floors or facade (towers, pylons, bridge piers).
 *   truss    bridge truss: braced side planes, a deck slab at the bottom, wind bracing on top.
 */
"use strict";
var Wander = (function () {
  const F3 = typeof Frame3D !== "undefined" ? Frame3D : require("./frame3d.js");
  const BAY = 4, STOREY = 3.5, GRAV = 9.81;
  const STEEL = { E: 200e9, G: 77e9, fy: 355e6, rho: 7850 };
  const CONC = { E: 30e9, G: 12.5e9, rho: 2400 };
  const WALL_T = 0.3, SLAB_T = 0.2, WALL_SHEAR_ALLOW = 3.0e6, WALL_COMP_ALLOW = 12e6;
  const R_QUAKE = 4; // force reduction for ductile design (codes call this R)

  // Steel catalogs. Proportions follow rolled I-sections (I ~ 1.8 A^2 strong, 0.6 A^2 weak, depth ~ 2.8 sqrt(A)).
  const I_SECTIONS = [], TUBES = [];
  for (let s = 0; s < 16; s++) {
    const A = 0.004 * Math.pow(1.3, s), d = 2.8 * Math.sqrt(A), Iz = 1.8 * A * A, Iy = 0.6 * A * A;
    I_SECTIONS.push({ A, Iz, Iy, J: 0.02 * A * A, d, b: 0.6 * d, Zz: Iz / (d / 2), Zy: Iy / (0.3 * d) });
  }
  for (let s = 0; s < 14; s++) {
    const A = 0.0015 * Math.pow(1.3, s), d = 3.2 * Math.sqrt(A), I = 0.9 * A * A;
    TUBES.push({ A, Iz: I, Iy: I, J: 2 * I, d, b: d, Zz: I / (d / 2), Zy: I / (d / 2) });
  }

  const SYSTEMS = {
    frame: { label: "Moment frame", short: "Frame", color: "#8fb4d8", facade: true, floors: true,
      desc: "Columns and beams welded rigidly together. Sideways loads are resisted by bending, which is flexible: tall frames sway a lot." },
    braced: { label: "Braced frame", short: "Braced", color: "#e0a458", facade: true, floors: true,
      desc: "Steel X-braces in every wall turn the frame into a vertical truss. Wind and quake forces travel down the braces as pure push and pull." },
    core: { label: "Concrete core", short: "Core", color: "#b9b2a7", facade: false, floors: true,
      desc: "Reinforced-concrete walls around stairs and lifts. Very stiff in shear, and they hold the rest of the building upright." },
    lattice: { label: "Open lattice", short: "Lattice", color: "#c07a5a", facade: false, floors: false,
      desc: "A braced cage with no floors or cladding. Wind blows through it, so towers and piers can be light." },
    truss: { label: "Bridge truss", short: "Truss", color: "#6f9a6a", facade: false, floors: false,
      desc: "Braced side walls with a road deck at the bottom. Deep trusses span far with little steel." },
  };
  const DEFAULT_SIZE = { // [column, beam, brace]
    frame: [8, 7, 6], braced: [6, 5, 6], core: [6, 5, 6], lattice: [3, 3, 4], truss: [7, 7, 7],
  };

  // ---------------------------------------------------------------------------------------------
  // Sites (the "travel" layer). Notes are plain data: add your own observations and photos here.
  // ---------------------------------------------------------------------------------------------
  const SITES = [
    {
      id: "chicago-hancock", place: "Chicago, USA", title: "The X-braced tube", kind: "city", use: "residential",
      inspired: "John Hancock Center (now 875 North Michigan Avenue), 1969",
      notes: [
        "The giant X's on the outside are the structure. Engineer Fazlur Khan and architect Bruce Graham (SOM) braced the outer walls so the whole building acts like one stiff hollow tube.",
        "Because the facade does the work against wind, the interior needs fewer heavy columns, and the tower used far less steel than a conventional frame of its height.",
      ],
      tryThis: "Switch to Structure view and turn the wind up. Then repaint the perimeter as Moment frame and compare the sway, the period and the steel tonnes.",
      look: "From Michigan Avenue, follow one X across several floors: each crossing lines up with a floor where the braces meet the columns.",
      preset: presetBracedTube,
    },
    {
      id: "chicago-willis", place: "Chicago, USA", title: "The bundled tube", kind: "city", use: "office",
      inspired: "Willis (Sears) Tower, 1973",
      notes: [
        "Nine square framed tubes are bundled together like a handful of straws. Each tube is stiff on its own, and together they share the wind.",
        "Some tubes stop partway up, which creates the famous setbacks and reduces the area the wind can push on near the top.",
      ],
      tryThis: "Delete the shorter tubes and watch the period and drift change. Which tubes carry the most load?",
      look: "Count the setbacks from the street. Each step is a tube ending.",
      preset: presetBundledTube,
    },
    {
      id: "taipei-101", place: "Taipei, Taiwan", title: "Core, outriggers and a giant damper", kind: "city", use: "office",
      inspired: "Taipei 101, 2004",
      notes: [
        "A stiff core in the middle is tied to the outer columns by deep braced floors (outriggers). When the tower leans, the outriggers make the outer columns push and pull, like the arms of a tightrope walker.",
        "Near the top hangs a tuned mass damper, a steel sphere weighing hundreds of tonnes that swings against the building's sway in typhoons and earthquakes. Visitors can see it.",
      ],
      tryThis: "Note the natural period, then remove the braced outrigger floors. Typhoon-strength wind (60+ m/s) shows the difference clearly.",
      look: "In the observatory, the damper's motion is a live readout of how the tower is moving.",
      preset: presetCoreOutrigger,
    },
    {
      id: "apartments", place: "Anywhere", title: "Concrete-core apartment block", kind: "city", use: "residential",
      inspired: "a typical mid-rise residential building",
      notes: [
        "Most apartment blocks are reinforced-concrete slabs on columns, kept upright against wind and earthquakes by a few concrete cores around stairs and lifts.",
        "Floor loads go slab to beam to column to foundation, and the cores take the sideways forces.",
      ],
      tryThis: "Delete one core and watch the building twist (torsion) in the sway animation. Cores far apart resist twisting best.",
      look: "Find the windowless parts of the facade. They usually hide the stair and lift cores.",
      preset: presetApartments,
    },
    {
      id: "truss-bridge", place: "Rivers everywhere", title: "Truss bridge", kind: "river", use: "bridge", span: 10,
      inspired: "Pratt (1844) and Warren (1848) truss patents",
      notes: [
        "Triangles cannot change shape without changing the length of a side, so a truss turns bending into pure tension and compression in its members.",
        "The deeper the truss, the smaller the chord forces. That is why long spans have tall trusses.",
      ],
      tryThis: "Add a second storey of truss cubes to make it deeper, and compare the steel tonnes and deflection.",
      look: "On a Pratt truss the diagonals slope toward the middle and are thin (tension); the verticals are chunkier.",
      preset: presetTrussBridge,
    },
    {
      id: "forth", place: "Edinburgh, Scotland", title: "Cantilever bridge", kind: "river", use: "bridge", span: 14,
      inspired: "Forth Bridge, 1890",
      notes: [
        "Each tower holds two arms reaching out in opposite directions, balanced like a see-saw. Short suspended spans join the arms in the middle.",
        "Engineers John Fowler and Benjamin Baker explained it with a famous photo: two men in chairs with their arms out as cantilevers, holding a third man between them.",
      ],
      tryThis: "Remove the middle deck cubes. Do the arms still stand on their own?",
      look: "From the shore, the tubes in compression are huge and round; the members in tension are lighter lattice girders.",
      preset: presetCantilever,
    },
    {
      id: "paris-lattice", place: "Paris, France", title: "Wind-shaped lattice tower", kind: "city", use: "tower",
      inspired: "Eiffel Tower, 1889",
      notes: [
        "Built from wrought iron as an open lattice, so wind mostly passes through. The curved, tapering profile follows the way wind forces grow toward the base.",
        "The wide stance of the four legs is what resists overturning.",
      ],
      tryThis: "Make the base narrower and watch the leg forces and the sway climb.",
      look: "Stand under the centre and look up: every big member is itself a smaller lattice.",
      preset: presetLattice,
    },
    {
      id: "free-city", place: "Free build", title: "Empty city lot", kind: "city", use: "office",
      inspired: "", notes: ["A flat lot with firm ground. Stack cubes to build anything."],
      tryThis: "Build the same 20-storey tower three ways (frame, braced, core) and compare the steel needed.", look: "", preset: () => [],
    },
    {
      id: "free-river", place: "Free build", title: "Empty river", kind: "river", use: "bridge", span: 12,
      inspired: "", notes: ["Banks on either side, a riverbed below the road level. Piers can stand on the riverbed."],
      tryThis: "Can you cross with the least steel? Try a deep truss, then a pier in the middle.", look: "", preset: () => [],
    },
  ];

  function siteRules(site) {
    if (site.kind === "river") {
      const S = site.span;
      return {
        S, bedLevel: -2,
        isSupport: (i, j) => (j === 0 && (i <= 0 || i >= S)) || (j === -2 && i >= 0 && i <= S),
        canBuild: (i, j, k) => k >= -3 && k < 3 && i >= -3 && i < S + 3 && j < 12 && j >= (i >= 0 && i < S ? -2 : 0),
        floorLevel: (i) => (i >= 0 && i < S ? -2 : 0),
      };
    }
    return {
      isSupport: (i, j) => j === 0,
      canBuild: (i, j, k) => i >= -6 && i < 6 && k >= -6 && k < 6 && j >= 0 && j < 60,
      floorLevel: () => 0,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Presets
  // ---------------------------------------------------------------------------------------------
  function box(out, i0, i1, j0, j1, k0, k1, sys) {
    for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) for (let k = k0; k < k1; k++) out.push([i, j, k, sys]);
    return out;
  }
  function presetBracedTube() {
    const v = [];
    for (let j = 0; j < 30; j++)
      for (let i = -2; i < 2; i++)
        for (let k = -2; k < 2; k++) v.push([i, j, k, i === -2 || i === 1 || k === -2 || k === 1 ? "braced" : "frame"]);
    return v;
  }
  function presetBundledTube() {
    const H = [[14, 22, 14], [22, 28, 26], [14, 26, 18]];
    const v = [];
    for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) box(v, a - 1, a, 0, H[a][b], b - 1, b, "frame");
    return v;
  }
  function presetCoreOutrigger() {
    const v = [];
    for (let j = 0; j < 32; j++)
      for (let i = -2; i < 2; i++)
        for (let k = -2; k < 2; k++) {
          const core = i >= -1 && i < 1 && k >= -1 && k < 1;
          v.push([i, j, k, core ? "core" : j % 8 === 7 ? "braced" : "frame"]);
        }
    return v;
  }
  function presetApartments() {
    const v = [];
    box(v, -4, 3, 0, 8, -1, 1, "frame");
    box(v, 1, 3, 0, 8, 1, 4, "frame");
    const cores = [[-4, -1], [1, 3]];
    for (const r of v) if (cores.some(([i, k]) => r[0] === i && r[2] === k)) r[3] = "core";
    return v;
  }
  function presetTrussBridge() {
    return box([], 0, 10, 0, 1, -1, 1, "truss");
  }
  function presetCantilever() {
    const v = [];
    for (const i0 of [3, 9]) box(v, i0, i0 + 2, -2, 3, -1, 1, "lattice");
    box(v, 0, 14, 0, 1, -1, 1, "truss");
    for (const [a, b] of [[1, 3], [5, 7], [7, 9], [11, 13]]) box(v, a, b, 1, 2, -1, 1, "truss");
    // remove duplicates (truss wins at deck level)
    const m = new Map();
    for (const r of v) m.set(r[0] + "," + r[1] + "," + r[2], r);
    return [...m.values()];
  }
  function presetLattice() {
    const v = [];
    for (const [i0, k0] of [[-3, -3], [2, -3], [-3, 2], [2, 2]]) box(v, i0, i0 + 2, 0, 4, k0, k0 + 2, "lattice");
    box(v, -3, 4, 4, 5, -3, 4, "lattice");
    box(v, -2, 3, 5, 7, -2, 3, "lattice");
    box(v, -1, 2, 7, 13, -1, 2, "lattice");
    box(v, 0, 1, 13, 22, 0, 1, "lattice");
    return v;
  }

  // ---------------------------------------------------------------------------------------------
  // Voxels -> structural model
  // ---------------------------------------------------------------------------------------------
  const vkey = (i, j, k) => i + "," + j + "," + k;

  function loadsFor(use) {
    // [floor dead, floor live, roof live] in Pa
    if (use === "bridge") return { dead: 5.0e3, live: 5.0e3, roofLive: 0 };
    if (use === "office") return { dead: 4.0e3, live: 3.0e3, roofLive: 1.0e3 };
    if (use === "tower") return { dead: 3.0e3, live: 2.0e3, roofLive: 0 };
    return { dead: 4.0e3, live: 2.0e3, roofLive: 1.0e3 };
  }

  /** Equivalent X-diagonal area for a shear panel (concrete wall or slab) of size w x h, thickness t. */
  function equivalentDiagonalArea(w, h, t, mat) {
    const Ld = Math.hypot(w, h), cos = w / Ld;
    const k = (mat.G * t * w) / h; // panel shear stiffness
    return (k * Ld) / (2 * mat.E * cos * cos);
  }

  /**
   * Build the model.
   * voxels: array of [i, j, k, system].
   * Returns {nodes, fixed, elems, meta, panels, nodeIJK, ...} or {empty: true}.
   */
  function build(site, voxels, params) {
    const rules = siteRules(site);
    const occ = new Map();
    for (const v of voxels) occ.set(vkey(v[0], v[1], v[2]), v[3]);
    if (!occ.size) return { empty: true };
    const has = (i, j, k) => occ.has(vkey(i, j, k));

    // nodes, ordered level by level (small skyline band)
    const nodeSet = new Map();
    for (const v of voxels)
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) for (let dz = 0; dz < 2; dz++) nodeSet.set(vkey(v[0] + dx, v[1] + dy, v[2] + dz), [v[0] + dx, v[1] + dy, v[2] + dz]);
    const nodeIJK = [...nodeSet.values()].sort((a, b) => a[1] - b[1] || a[0] - b[0] || a[2] - b[2]);
    const nid = new Map(nodeIJK.map((p, i) => [vkey(p[0], p[1], p[2]), i]));
    const N = nodeIJK.length;
    const nodes = new Float64Array(3 * N), fixed = new Uint8Array(6 * N);
    nodeIJK.forEach((p, i) => {
      nodes[3 * i] = p[0] * BAY; nodes[3 * i + 1] = p[1] * STOREY; nodes[3 * i + 2] = p[2] * BAY;
      if (rules.isSupport(p[0], p[1], p[2])) for (let d = 0; d < 6; d++) fixed[6 * i + d] = 1;
    });
    const n = (i, j, k) => nid.get(vkey(i, j, k));
    const supported = (id) => fixed[6 * id] === 1;

    const L = loadsFor(site.use);
    const G = new Float64Array(6 * N); // gravity nodal loads (lumped parts)
    const edges = new Map(); // "a-b" -> member description
    const panels = { slabs: [], glass: [], walls: [] };
    const wallSet = new Set();
    let concreteVol = 0;

    const addEdge = (a, b, role, sys, truss) => {
      if (a > b) [a, b] = [b, a];
      const key = a + "-" + b;
      let e = edges.get(key);
      const rank = { column: 3, beam: 3, brace: 2, wall: 2, diaphragm: 1 }[role];
      if (!e) { e = { a, b, role, sys, truss, w: 0, rank }; edges.set(key, e); }
      else if (rank > e.rank || (rank === e.rank && sizeRank(sys, role) > sizeRank(e.sys, e.role))) { e.role = role; e.sys = sys; e.truss = truss; e.rank = rank; }
      return e;
    };
    const lump = (ids, force) => { for (const id of ids) G[6 * id + 1] -= force / ids.length; };

    for (const v of voxels) {
      const [i, j, k, sys] = v;
      const S = SYSTEMS[sys];
      const c = (dx, dy, dz) => n(i + dx, j + dy, k + dz);
      for (const [dx, dz] of [[0, 0], [1, 0], [1, 1], [0, 1]]) addEdge(c(dx, 0, dz), c(dx, 1, dz), "column", sys, false);
      for (const dy of [0, 1]) {
        addEdge(c(0, dy, 0), c(1, dy, 0), "beam", sys, false);
        addEdge(c(1, dy, 0), c(1, dy, 1), "beam", sys, false);
        addEdge(c(1, dy, 1), c(0, dy, 1), "beam", sys, false);
        addEdge(c(0, dy, 1), c(0, dy, 0), "beam", sys, false);
      }
      // floor / deck at the bottom face, roof at the top face
      const below = has(i, j - 1, k);
      const bottom = [c(0, 0, 0), c(1, 0, 0), c(1, 0, 1), c(0, 0, 1)];
      const top = [c(0, 1, 0), c(1, 1, 0), c(1, 1, 1), c(0, 1, 1)];
      const slab = (ids, kind, q) => {
        panels.slabs.push({ ids, kind });
        concreteVol += SLAB_T * BAY * BAY;
        if (ids.every(supported)) return; // slab on grade
        const ring = [[0, 1], [1, 2], [2, 3], [3, 0]];
        for (const [p, r] of ring) addEdge(ids[p], ids[r], "beam", sys, false).w += (q * BAY) / 4;
        addEdge(ids[0], ids[2], "diaphragm", sys, true);
        addEdge(ids[1], ids[3], "diaphragm", sys, true);
      };
      if (S.floors) slab(bottom, below && S.floors ? "floor" : "floor", L.dead + L.live);
      if (sys === "truss" && !(below && occ.get(vkey(i, j - 1, k)) === "truss")) slab(bottom, "deck", L.dead + L.live);
      if (S.floors && !has(i, j + 1, k)) slab(top, "roof", L.dead * 0.75 + L.roofLive);
      if (sys === "truss" && !has(i, j + 1, k)) { addEdge(top[0], top[2], "brace", sys, true); addEdge(top[1], top[3], "brace", sys, true); }

      // side faces: [neighbour offset, face corner nodes (bottom-a, bottom-b, top-b, top-a), outward normal]
      const faces = [
        [[-1, 0], [c(0, 0, 0), c(0, 0, 1), c(0, 1, 1), c(0, 1, 0)], [-1, 0]],
        [[1, 0], [c(1, 0, 0), c(1, 0, 1), c(1, 1, 1), c(1, 1, 0)], [1, 0]],
        [[0, -1], [c(0, 0, 0), c(1, 0, 0), c(1, 1, 0), c(0, 1, 0)], [0, -1]],
        [[0, 1], [c(0, 0, 1), c(1, 0, 1), c(1, 1, 1), c(0, 1, 1)], [0, 1]],
      ];
      for (const [[oi, ok], f, normal] of faces) {
        const exterior = !has(i + oi, j, k + ok);
        if (sys === "braced" || sys === "lattice") {
          addEdge(f[0], f[2], "brace", sys, true); addEdge(f[1], f[3], "brace", sys, true);
        } else if (sys === "core") {
          addEdge(f[0], f[2], "wall", sys, true); addEdge(f[1], f[3], "wall", sys, true);
          const wk = [...f].sort((a, b) => a - b).join("-");
          if (!wallSet.has(wk)) {
            wallSet.add(wk);
            const ek = (p, q) => Math.min(p, q) + "-" + Math.max(p, q);
            panels.walls.push({ ids: f, exterior, diag: [ek(f[0], f[2]), ek(f[1], f[3])] });
            const wt = WALL_T * BAY * STOREY * CONC.rho * GRAV;
            concreteVol += WALL_T * BAY * STOREY;
            lump(f, wt);
          }
        } else if (sys === "truss" && normal[1] !== 0 && exterior) {
          if ((i + j) % 2 === 0) addEdge(f[0], f[2], "brace", sys, true); else addEdge(f[1], f[3], "brace", sys, true);
        }
        if (S.facade && exterior) {
          panels.glass.push({ ids: f, normal, voxel: [i, j, k], sys });
          lump(f, 0.8e3 * BAY * STOREY);
        }
      }
    }

    // elements + sections
    const elems = [], meta = [];
    const sizes = params && params.sizes;
    const wallA = equivalentDiagonalArea(BAY, STOREY, WALL_T, CONC);
    const slabA = equivalentDiagonalArea(BAY, BAY, SLAB_T, CONC);
    const ijk = (id) => nodeIJK[id].join(",");
    for (const [key, e] of edges) {
      const gkey = ijk(e.a) + "|" + ijk(e.b); // geometric key: survives renumbering when cubes change
      const meta0 = { key, gkey, a: e.a, b: e.b, role: e.role, sys: e.sys };
      let el;
      if (e.role === "wall" || e.role === "diaphragm") {
        const A = e.role === "wall" ? wallA : slabA;
        el = { a: e.a, b: e.b, truss: true, E: CONC.E, G: CONC.G, A, Iy: 0, Iz: 0, J: 0, w: 0 };
        meta0.concrete = true;
        meta0.A = A;
      } else {
        const cat = e.role === "brace" ? TUBES : I_SECTIONS;
        const d = DEFAULT_SIZE[e.sys] || DEFAULT_SIZE.frame;
        let s = sizes && sizes.has(gkey) ? sizes.get(gkey) : d[e.role === "column" ? 0 : e.role === "beam" ? 1 : 2];
        s = Math.max(0, Math.min(cat.length - 1, s));
        const sec = cat[s];
        el = { a: e.a, b: e.b, truss: e.truss, E: STEEL.E, G: STEEL.G, A: sec.A, Iy: sec.Iy, Iz: sec.Iz, J: sec.J, w: 0 };
        meta0.size = s; meta0.cat = e.role === "brace" ? "tube" : "I"; meta0.sec = sec;
      }
      elems.push(el);
      meta.push(meta0);
    }
    // wall diagonals know their partner, so the wall check can separate shear from gravity squeeze
    const midx = new Map(meta.map((md, m) => [md.key, m]));
    for (const w of panels.walls) {
      const p = midx.get(w.diag[0]), q = midx.get(w.diag[1]);
      if (p !== undefined && q !== undefined && meta[p].role === "wall" && meta[q].role === "wall") { meta[p].partner = q; meta[q].partner = p; }
    }
    // distributed + self weight
    elems.forEach((el, m) => {
      const e = edges.get(meta[m].key);
      const a = el.a, b = el.b;
      const dy = nodes[3 * b + 1] - nodes[3 * a + 1];
      const len = Math.hypot(nodes[3 * b] - nodes[3 * a], dy, nodes[3 * b + 2] - nodes[3 * a + 2]);
      const selfW = meta[m].concrete ? 0 : STEEL.rho * GRAV * el.A; // N/m (walls/slabs counted separately)
      const horizontal = Math.abs(dy) < 1e-9 && !el.truss;
      if (horizontal) el.w = e.w + selfW;
      else { lump([a, b], selfW * len); if (e.w) lump([a, b], e.w * len); }
      meta[m].L = len;
    });

    // lumped mass from all gravity loads (nodal + distributed), translational DOFs
    const mass = new Float64Array(6 * N);
    const addMass = (id, kg) => { mass[6 * id] += kg; mass[6 * id + 1] += kg; mass[6 * id + 2] += kg; };
    for (let i = 0; i < N; i++) addMass(i, -G[6 * i + 1] / GRAV);
    elems.forEach((el, m) => { if (el.w) { const kg = (el.w * meta[m].L) / GRAV / 2; addMass(el.a, kg); addMass(el.b, kg); } });
    for (let i = 0; i < N; i++) if (supported(i)) { mass[6 * i] = 0; mass[6 * i + 1] = 0; mass[6 * i + 2] = 0; }

    let baseY = Infinity, topY = -Infinity;
    nodeIJK.forEach((p, i) => { if (supported(i)) baseY = Math.min(baseY, nodes[3 * i + 1]); topY = Math.max(topY, nodes[3 * i + 1]); });
    return { site, nodes, fixed, elems, meta, panels, nodeIJK, G, mass, N, baseY, topY, concreteVol, occ };
  }

  function sizeRank(sys, role) {
    const d = DEFAULT_SIZE[sys] || DEFAULT_SIZE.frame;
    return d[role === "column" ? 0 : role === "beam" ? 1 : 2];
  }

  // ---------------------------------------------------------------------------------------------
  // Lateral loads
  // ---------------------------------------------------------------------------------------------
  function windLoads(model, V, dirDeg) {
    const F = new Float64Array(6 * model.N);
    if (!V) return F;
    const dx = Math.cos((dirDeg * Math.PI) / 180), dz = Math.sin((dirDeg * Math.PI) / 180);
    const q = (y) => 0.5 * 1.25 * V * V * 1.3 * Math.pow(Math.max(5, y - Math.min(0, model.baseY) + 5) / 10, 0.28);
    const X = model.nodes;
    const push = (ids, normal, area) => {
      const facing = -(normal[0] * dx + normal[1] * dz); // > 0 when the wind blows onto this face
      if (facing <= 0) return;
      const yc = ids.reduce((s, id) => s + X[3 * id + 1], 0) / ids.length;
      const f = q(yc) * area * facing;
      for (const id of ids) { F[6 * id] += (-normal[0] * f) / ids.length; F[6 * id + 2] += (-normal[1] * f) / ids.length; }
    };
    for (const g of model.panels.glass) push(g.ids, g.normal, BAY * STOREY);
    // open systems: wind on members (solidity ~ 25% of the face) on every exterior face
    const occ = model.occ;
    for (const [key, sys] of occ) {
      if (SYSTEMS[sys].facade) continue;
      const [i, j, k] = key.split(",").map(Number);
      const nodeId = (a, b, c) => nodeIndex(model, a, b, c);
      const solid = sys === "core" ? 1.0 : 0.25;
      const faces = [[[-1, 0], [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]]], [[1, 0], [[1, 0, 0], [1, 0, 1], [1, 1, 1], [1, 1, 0]]],
        [[0, -1], [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]]], [[0, 1], [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]]]];
      for (const [nrm, cs] of faces) {
        if (occ.has(vkey(i + nrm[0], j, k + nrm[1]))) continue;
        push(cs.map(([a, b, c]) => nodeId(i + a, j + b, k + c)), nrm, BAY * STOREY * solid);
      }
    }
    return F;
  }

  function nodeIndex(model, i, j, k) {
    if (!model._nid) model._nid = new Map(model.nodeIJK.map((p, x) => [vkey(p[0], p[1], p[2]), x]));
    return model._nid.get(vkey(i, j, k));
  }

  /** Equivalent static earthquake: base shear V = Sa(T) W / R, distributed in proportion to mass x height. */
  function quakeLoads(model, pga, dirDeg, period) {
    const F = new Float64Array(6 * model.N);
    const info = { V: 0, Sa: 0, W: 0 };
    if (!pga || !period) return { F, info };
    const Sa = period <= 0.6 ? 2.5 * pga : (2.5 * pga * 0.6) / period;
    let W = 0, sum = 0;
    for (let i = 0; i < model.N; i++) {
      const m = model.mass[6 * i];
      W += m * GRAV;
      sum += m * (model.nodes[3 * i + 1] - model.baseY);
    }
    const V = (Sa * W) / R_QUAKE;
    const dx = Math.cos((dirDeg * Math.PI) / 180), dz = Math.sin((dirDeg * Math.PI) / 180);
    for (let i = 0; i < model.N; i++) {
      const f = (V * model.mass[6 * i] * (model.nodes[3 * i + 1] - model.baseY)) / sum;
      F[6 * i] += f * dx; F[6 * i + 2] += f * dz;
    }
    return { F, info: { V, Sa, W } };
  }

  // ---------------------------------------------------------------------------------------------
  // Member checks
  // ---------------------------------------------------------------------------------------------
  function utilization(model, f, m, fe) {
    const el = model.elems[m], md = model.meta[m], L = md.L;
    const act = F3.memberActions(f, m, L, fe);
    if (md.role === "diaphragm") return { u: 0, act, mode: "" };
    if (md.concrete) {
      // An X pair models a wall panel: the antisymmetric part of the pair is shear, the symmetric part
      // is vertical compression (gravity). V = |N1 - N2| cos(theta), P = -(N1 + N2) sin(theta).
      const cos = BAY / L, sin = STOREY / L;
      const N2 = md.partner !== undefined ? -f[12 * md.partner] : -act.N;
      const V = Math.abs(act.N - N2) * cos, P = Math.max(0, -(act.N + N2) * sin);
      const area = WALL_T * BAY;
      const us = V / area / WALL_SHEAR_ALLOW, uc = P / area / WALL_COMP_ALLOW;
      return { u: Math.max(us, uc), act, mode: us >= uc ? "wall shear" : "wall crushing" };
    }
    const sec = md.sec, fy = STEEL.fy;
    const Pcr = (Math.PI * Math.PI * STEEL.E * Math.min(sec.Iy, sec.Iz)) / (L * L);
    const axial = act.N >= 0 ? act.N / (sec.A * fy) : -act.N / Math.min(sec.A * fy, Pcr);
    const bend = el.truss ? 0 : act.Mz / (sec.Zz * fy) + act.My / (sec.Zy * fy);
    const u = axial + bend;
    const mode = el.truss ? (act.N >= 0 ? "tension" : Pcr < sec.A * fy ? "buckling" : "compression")
      : bend > axial ? "bending" : act.N >= 0 ? "tension" : "compression";
    return { u, act, mode };
  }

  // ---------------------------------------------------------------------------------------------
  // Analysis (with optional engineer-style auto sizing)
  // ---------------------------------------------------------------------------------------------
  const CASES = ["Gravity", "Gravity + wind", "Gravity + earthquake"];

  function analyze(site, voxels, params) {
    const t0 = Date.now();
    params = Object.assign({ wind: 30, dir: 0, pga: 0.2, autosize: true }, params || {});
    // Warm start from the previous sizing (params.warmSizes: [[gkey, size]]) so edits re-size quickly.
    const warm = params.autosize && params.warmSizes ? new Map(params.warmSizes) : null;
    const sizes = warm ? new Map(warm) : new Map();
    let model, res, utils, stiffPasses = 0;
    const maxIt = params.autosize ? 12 : 1;
    for (let it = 0; it < maxIt; it++) {
      model = build(site, voxels, { sizes: it || warm ? sizes : null });
      if (model.empty) return { empty: true };
      res = runCases(model, params);
      if (!res.ok) return { ok: false, failNode: res.failNode, model: lightModel(model), ms: Date.now() - t0 };
      utils = envelope(model, res);
      if (it === maxIt - 1) break;
      // 1) strength: smallest catalog size at <= 85% (shrinking allowed in the first passes only)
      let changed = false, nChanged = 0;
      model.meta.forEach((md, m) => {
        if (md.concrete) return;
        const cat = md.cat === "tube" ? TUBES : I_SECTIONS;
        const u = utils.u[m], A = cat[md.size].A;
        const p = model.elems[m].truss ? (utils.mode[m] === "buckling" ? 2 : 1) : 1.5;
        const est = (k) => u * Math.pow(A / cat[k].A, p);
        let s = md.size;
        if (u > 0.85) { while (s < cat.length - 1 && est(s) > 0.85) s++; } // grow
        else if (!warm && it < 3 && !stiffPasses) { // shrink, with a hysteresis band (grow > 85%, shrink < 70%)
          let k = 0;
          while (k < cat.length - 1 && est(k) > 0.7) k++;
          if (k < s) s = k;
        }
        if (s !== md.size) { changed = true; nChanged++; }
        sizes.set(md.gkey, s);
      });
      if (params.debug) console.log("iter", it, "changed", nChanged, "maxU", Math.max(...utils.u).toFixed(3));
      if (changed) continue;
      // 2) stiffness: buildings must not sway more than H/400 per storey in wind. Stiffen the steel
      //    lateral system one catalog step at a time until they don't (this is what governs tall towers).
      const drift = storeyDrift(model, res.disp[1]);
      if (site.kind === "city" && drift > 1 / 400 && stiffPasses < 6) {
        stiffPasses++;
        model.meta.forEach((md) => { if (!md.concrete && md.role !== "diaphragm") sizes.set(md.gkey, Math.min((md.cat === "tube" ? TUBES : I_SECTIONS).length - 1, md.size + 1)); });
        continue;
      }
      break;
    }
    const out = summarize(site, model, res, utils, params, Date.now() - t0);
    out.stats.stiffnessPasses = stiffPasses;
    out.sizes = params.autosize ? model.meta.filter((md) => !md.concrete).map((md) => [md.gkey, md.size]) : null;
    return out;
  }

  function storeyDrift(model, U) {
    const levels = new Map(), X = model.nodes;
    for (let i = 0; i < model.N; i++) {
      const y = Math.round(X[3 * i + 1] * 100);
      levels.set(y, Math.max(levels.get(y) || 0, Math.hypot(U[6 * i], U[6 * i + 2])));
    }
    const ys = [...levels.keys()].sort((a, b) => a - b);
    let worst = 0;
    for (let s = 1; s < ys.length; s++) worst = Math.max(worst, Math.abs(levels.get(ys[s]) - levels.get(ys[s - 1])) / ((ys[s] - ys[s - 1]) / 100));
    return worst;
  }

  function runCases(model, params) {
    const G = model.G;
    const W = windLoads(model, params.wind, params.dir);
    const gw = new Float64Array(G.length);
    for (let i = 0; i < G.length; i++) gw[i] = G[i] + W[i];
    let quakeInfo = null;
    const start = [Math.cos((params.dir * Math.PI) / 180), Math.sin((params.dir * Math.PI) / 180)];
    const r = F3.solve(model, [G, gw], {
      modes: true, mass: model.mass, modeStart: [start[0] + 0.05, start[1] + 0.05],
      extraCases: (mode) => {
        const q = quakeLoads(model, params.pga, params.dir, mode ? mode.period : 0);
        quakeInfo = q.info;
        const gq = new Float64Array(G.length);
        for (let i = 0; i < G.length; i++) gq[i] = G[i] + q.F[i];
        return [gq];
      },
    });
    if (!r) return { ok: false, failNode: F3.solve.failNode };
    r.ok = true;
    r.quake = quakeInfo;
    r.windTotal = W.reduce((s, v, i) => (i % 6 === 0 || i % 6 === 2 ? s + v * v : s), 0);
    return r;
  }

  function envelope(model, res) {
    const M = model.elems.length, C = res.forces.length;
    const u = new Float64Array(M), mode = new Array(M), uCase = [];
    const govCase = new Int8Array(M);
    for (let c = 0; c < C; c++) {
      const uc = new Float64Array(M);
      for (let m = 0; m < M; m++) {
        const r = utilization(model, res.forces[c], m, res.fe[m]);
        uc[m] = r.u;
        if (c === 0 || r.u > u[m]) { u[m] = r.u; mode[m] = r.mode; govCase[m] = c; }
      }
      uCase.push(uc);
    }
    return { u, mode, uCase, govCase };
  }

  function lightModel(model) {
    return { nodes: model.nodes, meta: model.meta.map(stripMeta), panels: model.panels, N: model.N, fixed: model.fixed, nodeIJK: model.nodeIJK };
  }
  function stripMeta(md) {
    return { key: md.key, a: md.a, b: md.b, role: md.role, sys: md.sys, size: md.size, cat: md.cat, concrete: !!md.concrete, L: md.L, d: md.sec ? md.sec.d : 0.3, bw: md.sec ? md.sec.b : 0.3, A: md.sec ? md.sec.A : md.A };
  }

  function summarize(site, model, res, utils, params, ms) {
    const X = model.nodes, N = model.N;
    let steel = 0;
    model.meta.forEach((md) => { if (!md.concrete) steel += STEEL.rho * md.sec.A * md.L; });
    const floorArea = model.panels.slabs.filter((s) => s.kind === "floor").length * BAY * BAY;
    const height = model.topY - model.baseY;
    // drift under wind (case 1) and quake (case 2): top lateral displacement, worst storey drift ratio
    const lateral = (c) => {
      const U = res.disp[c];
      let top = 0, worstRatio = 0;
      const levels = new Map();
      for (let i = 0; i < N; i++) {
        const h = Math.hypot(U[6 * i], U[6 * i + 2]);
        const y = Math.round(X[3 * i + 1] * 100);
        levels.set(y, Math.max(levels.get(y) || 0, h));
        if (Math.abs(X[3 * i + 1] - model.topY) < 1e-6) top = Math.max(top, h);
      }
      const ys = [...levels.keys()].sort((a, b) => a - b);
      for (let s = 1; s < ys.length; s++) {
        const dh = (ys[s] - ys[s - 1]) / 100;
        worstRatio = Math.max(worstRatio, Math.abs(levels.get(ys[s]) - levels.get(ys[s - 1])) / dh);
      }
      return { top, worstRatio };
    };
    let maxDefl = 0;
    for (let i = 0; i < N; i++) maxDefl = Math.max(maxDefl, Math.abs(res.disp[0][6 * i + 1]));
    let worst = 0;
    for (let m = 1; m < utils.u.length; m++) if (utils.u[m] > utils.u[worst]) worst = m;
    const failing = utils.u.reduce((s, u) => s + (u > 1 ? 1 : 0), 0);
    return {
      ok: true, ms,
      model: lightModel(model),
      disp: res.disp, util: utils.u, utilCase: utils.uCase, mode: utils.mode, govCase: utils.govCase,
      period: res.mode ? res.mode.period : null, modeShape: res.mode ? res.mode.shape : null,
      quake: res.quake,
      stats: {
        height, floors: new Set(model.panels.slabs.filter((s) => s.kind === "floor").map((s) => X[3 * s.ids[0] + 1])).size,
        floorArea, steelTonnes: steel / 1000, concreteM3: model.concreteVol,
        steelPerM2: floorArea ? steel / floorArea : null,
        wind: lateral(1), quakeDrift: lateral(2), maxGravityDefl: maxDefl,
        maxUtil: utils.u[worst], worst, worstMode: utils.mode[worst], worstRole: model.meta[worst].role, failing,
        members: model.elems.length, joints: N, cubes: model.occ.size,
      },
      params,
    };
  }

  return {
    BAY, STOREY, STEEL, CONC, SYSTEMS, SITES, CASES, I_SECTIONS, TUBES,
    siteRules, build, analyze, lightModel, windLoads, quakeLoads, equivalentDiagonalArea, vkey,
  };
})();
if (typeof module !== "undefined") module.exports = Wander;
