/* app.js: Wanderspan 3D view, building tools, analysis scheduling and panels. */
"use strict";
(function () {
  const W = Wander, B = W.BAY, H = W.STOREY;
  const $ = (id) => document.getElementById(id);

  // ----------------------------------------------------------------------------------------------
  // State and storage (localStorage is a per-viewer convenience; everything works without it)
  // ----------------------------------------------------------------------------------------------
  const store = {
    get(k, d) { try { const v = localStorage.getItem("wanderspan." + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem("wanderspan." + k, JSON.stringify(v)); } catch (e) { /* ignore */ } },
  };
  const S = {
    site: null, voxels: new Map(), tool: "add", sys: "frame", view: "architecture", showCase: 3,
    params: { wind: 30, pga: 0.2, dir: 0, autosize: true }, exag: 1.5, sway: false,
    undo: [], redo: [], result: null, model: null, version: 0, inFlight: false, pending: false, cold: true,
    hover: null, failNode: -1,
  };

  // ----------------------------------------------------------------------------------------------
  // Three.js setup
  // ----------------------------------------------------------------------------------------------
  const canvas = $("view");
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputEncoding = THREE.sRGBEncoding;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, 0.5, 2000);
  scene.background = skyTexture();
  scene.fog = new THREE.Fog(0xdfe9f1, 220, 700);
  scene.add(new THREE.HemisphereLight(0xdfefff, 0x8a8170, 0.75));
  const sun = new THREE.DirectionalLight(0xfff3dd, 1.25);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.03;
  scene.add(sun, sun.target);

  function skyTexture() {
    const c = document.createElement("canvas"); c.width = 4; c.height = 256;
    const g = c.getContext("2d"), gr = g.createLinearGradient(0, 0, 0, 256);
    gr.addColorStop(0, "#7fb2df"); gr.addColorStop(0.55, "#cfe2f0"); gr.addColorStop(1, "#eef2ee");
    g.fillStyle = gr; g.fillRect(0, 0, 4, 256);
    const t = new THREE.CanvasTexture(c); t.encoding = THREE.sRGBEncoding; return t;
  }

  // ----------------------------------------------------------------------------------------------
  // Orbit controls (drag: orbit, right-drag / two fingers: pan, wheel / pinch: zoom)
  // ----------------------------------------------------------------------------------------------
  const orbit = { target: new THREE.Vector3(0, 20, 0), r: 120, theta: 0.8, phi: 1.1 };
  function applyCamera() {
    orbit.phi = Math.max(0.12, Math.min(1.52, orbit.phi));
    orbit.r = Math.max(8, Math.min(600, orbit.r));
    const t = orbit.target, sp = Math.sin(orbit.phi);
    camera.position.set(t.x + orbit.r * sp * Math.cos(orbit.theta), t.y + orbit.r * Math.cos(orbit.phi), t.z + orbit.r * sp * Math.sin(orbit.theta));
    camera.lookAt(t);
    // keep the shadow camera around what we are looking at
    const sr = Math.max(40, Math.min(160, orbit.r * 0.8));
    sun.position.set(t.x + 80, t.y + 140, t.z + 50);
    sun.target.position.copy(t);
    const sc = sun.shadow.camera;
    sc.left = -sr; sc.right = sr; sc.top = sr; sc.bottom = -sr; sc.near = 10; sc.far = 400;
    sc.updateProjectionMatrix();
  }
  const pointers = new Map();
  let drag = null;
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, [e.clientX, e.clientY]);
    if (pointers.size === 1) drag = { x: e.clientX, y: e.clientY, moved: 0, pan: e.button === 2 || e.shiftKey && e.button === 1, button: e.button, shift: e.shiftKey };
    else drag = { pinch: pinchState(), moved: 99 };
  });
  canvas.addEventListener("pointermove", (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) { hoverAt(e.clientX, e.clientY); return; }
    pointers.set(e.pointerId, [e.clientX, e.clientY]);
    if (!drag) return;
    if (drag.pinch) {
      const now = pinchState();
      orbit.r *= drag.pinch.d / Math.max(1, now.d);
      panBy(now.x - drag.pinch.x, now.y - drag.pinch.y);
      drag.pinch = now;
      applyCamera();
      return;
    }
    const dx = e.clientX - prev[0], dy = e.clientY - prev[1];
    drag.moved += Math.abs(dx) + Math.abs(dy);
    if (drag.moved < 4) return;
    if (drag.pan) panBy(dx, dy);
    else { orbit.theta += dx * 0.006; orbit.phi -= dy * 0.006; }
    applyCamera();
    hideTip();
  });
  const endPointer = (e) => {
    pointers.delete(e.pointerId);
    if (drag && !drag.pinch && drag.moved < 4 && pointers.size === 0 && drag.button === 0) clickAt(e.clientX, e.clientY, drag.shift || e.shiftKey);
    if (pointers.size === 0) drag = null;
  };
  canvas.addEventListener("pointerup", endPointer);
  canvas.addEventListener("pointercancel", (e) => { pointers.delete(e.pointerId); drag = null; });
  canvas.addEventListener("wheel", (e) => { e.preventDefault(); orbit.r *= Math.exp(e.deltaY * 0.0012); applyCamera(); }, { passive: false });
  function pinchState() {
    const p = [...pointers.values()];
    return { d: Math.hypot(p[0][0] - p[1][0], p[0][1] - p[1][1]), x: (p[0][0] + p[1][0]) / 2, y: (p[0][1] + p[1][1]) / 2 };
  }
  function panBy(dx, dy) {
    const k = orbit.r * 0.0016;
    const right = new THREE.Vector3(-Math.sin(orbit.theta), 0, Math.cos(orbit.theta));
    orbit.target.addScaledVector(right, -dx * k);
    orbit.target.y = Math.max(-5, orbit.target.y + dy * k);
  }

  // ----------------------------------------------------------------------------------------------
  // Materials and textures
  // ----------------------------------------------------------------------------------------------
  function canvasTex(w, h, draw, repeat) {
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    draw(c.getContext("2d"), w, h);
    const t = new THREE.CanvasTexture(c);
    t.encoding = THREE.sRGBEncoding;
    t.anisotropy = 4;
    if (repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(repeat[0], repeat[1]); }
    return t;
  }
  const glassTex = canvasTex(256, 224, (g, w, h) => {
    const gr = g.createLinearGradient(0, 0, w, h);
    gr.addColorStop(0, "#a9cde6"); gr.addColorStop(0.5, "#6f9fc4"); gr.addColorStop(1, "#4d7ea6");
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
    g.fillStyle = "rgba(255,255,255,.18)"; g.beginPath(); g.moveTo(0, h * 0.7); g.lineTo(w * 0.6, 0); g.lineTo(w * 0.8, 0); g.lineTo(0, h); g.fill();
    g.fillStyle = "#2c3742";
    g.fillRect(0, 0, w, 10); g.fillRect(0, h - 26, w, 26); // spandrel at the floor line
    for (const x of [0, w / 3, (2 * w) / 3, w - 6]) g.fillRect(x, 0, 6, h);
  });
  const concreteTex = canvasTex(256, 256, (g, w, h) => {
    g.fillStyle = "#bdb7ad"; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 2600; i++) { g.fillStyle = `rgba(${Math.random() < 0.5 ? "0,0,0" : "255,255,255"},${Math.random() * 0.06})`; g.fillRect(Math.random() * w, Math.random() * h, 2, 2); }
    g.strokeStyle = "rgba(0,0,0,.12)"; g.lineWidth = 2;
    for (let y = 0; y <= h; y += h / 3) { g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); }
    g.fillStyle = "rgba(0,0,0,.18)";
    for (let x = w / 6; x < w; x += w / 3) for (let y = h / 6; y < h; y += h / 3) { g.beginPath(); g.arc(x, y, 3, 0, 7); g.fill(); }
  });
  const homeTex = canvasTex(256, 224, (g, w, h) => {
    g.fillStyle = "#e7dccb"; g.fillRect(0, 0, w, h); // rendered wall
    for (let i = 0; i < 900; i++) { g.fillStyle = `rgba(120,100,80,${Math.random() * 0.05})`; g.fillRect(Math.random() * w, Math.random() * h, 2, 2); }
    for (const x0 of [28, 148]) {
      const gr = g.createLinearGradient(0, 40, 0, 170);
      gr.addColorStop(0, "#8fb3cc"); gr.addColorStop(1, "#4e6f87");
      g.fillStyle = "#5b5148"; g.fillRect(x0 - 4, 36, 88, 142);
      g.fillStyle = gr; g.fillRect(x0, 40, 80, 134);
      g.fillStyle = "#f2efe8"; g.fillRect(x0 + 38, 40, 4, 134); g.fillRect(x0, 104, 80, 4);
    }
    g.fillStyle = "#8a8178"; g.fillRect(0, h - 22, w, 22); // floor band / balcony edge
    g.fillStyle = "#4a4540"; for (let x = 0; x < w; x += 12) g.fillRect(x, h - 46, 3, 24); g.fillRect(0, h - 48, w, 4); // railing
  });
  const MAT = {
    steel: new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 0.45, roughness: 0.45 }),
    slab: new THREE.MeshStandardMaterial({ color: 0xd9d6cf, roughness: 0.9 }),
    deck: new THREE.MeshStandardMaterial({ color: 0x4a4e55, roughness: 0.85 }),
    glass: new THREE.MeshStandardMaterial({ map: glassTex, transparent: true, opacity: 0.82, roughness: 0.15, metalness: 0.25 }),
    home: new THREE.MeshStandardMaterial({ map: homeTex, roughness: 0.85 }),
    wall: new THREE.MeshStandardMaterial({ map: concreteTex, color: 0xffffff, roughness: 0.95 }),
    ghost: new THREE.MeshBasicMaterial({ color: 0x3fae6a, transparent: true, opacity: 0.28, depthWrite: false }),
    pick: new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false, colorWrite: false }),
  };
  const ARCH_COLORS = { frame: 0x6f7b88, braced: 0x2e3238, core: 0x7d8590, lattice: 0x8d4b33, truss: 0x58745a };

  // ----------------------------------------------------------------------------------------------
  // Environment (city lot or river crossing)
  // ----------------------------------------------------------------------------------------------
  let envGroup = null;
  function buildEnvironment(site) {
    if (envGroup) { scene.remove(envGroup); envGroup.traverse((o) => { if (o.geometry) o.geometry.dispose(); }); }
    envGroup = new THREE.Group();
    scene.add(envGroup);
    const rnd = mulberry(7);
    if (site.kind === "city") {
      const street = canvasTex(1024, 1024, (g, w) => {
        const s = w / 240; // 240 m square
        g.fillStyle = "#56595e"; g.fillRect(0, 0, w, w);
        const X = (m) => (m + 120) * s;
        g.fillStyle = "#c9c4b8"; g.fillRect(X(-27), X(-27), 54 * s, 54 * s); // plaza / lot
        g.fillStyle = "#d8d3c7"; g.fillRect(X(-24), X(-24), 48 * s, 48 * s);
        g.strokeStyle = "rgba(0,0,0,.08)"; g.lineWidth = 1;
        for (let m = -24; m <= 24; m += 4) { g.beginPath(); g.moveTo(X(m), X(-24)); g.lineTo(X(m), X(24)); g.stroke(); g.beginPath(); g.moveTo(X(-24), X(m)); g.lineTo(X(24), X(m)); g.stroke(); }
        g.strokeStyle = "#e9e2c9"; g.lineWidth = 3; g.setLineDash([22, 18]);
        for (const m of [-34, 34, -110, 110]) {
          g.beginPath(); g.moveTo(0, X(m)); g.lineTo(w, X(m)); g.stroke();
          g.beginPath(); g.moveTo(X(m), 0); g.lineTo(X(m), w); g.stroke();
        }
        g.setLineDash([]);
        g.fillStyle = "#9b9a94";
        for (const [a, b] of [[-120, -41], [41, 120]]) for (const [c, d] of [[-120, -41], [41, 120]]) g.fillRect(X(a), X(c), (b - a) * s, (d - c) * s);
        for (const [a, b] of [[-120, -41], [41, 120]]) { g.fillRect(X(a), X(-27), (b - a) * s, 54 * s); g.fillRect(X(-27), X(a), 54 * s, (b - a) * s); }
      });
      const ground = new THREE.Mesh(new THREE.PlaneGeometry(240, 240), new THREE.MeshStandardMaterial({ map: street, roughness: 1 }));
      ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true; envGroup.add(ground);
      const outer = new THREE.Mesh(new THREE.PlaneGeometry(1600, 1600), new THREE.MeshStandardMaterial({ color: 0x8f938f, roughness: 1 }));
      outer.rotation.x = -Math.PI / 2; outer.position.y = -0.05; outer.receiveShadow = true; envGroup.add(outer);
      // context blocks
      const winTex = canvasTex(64, 128, (g, w, h) => {
        g.fillStyle = "#cfcac1"; g.fillRect(0, 0, w, h);
        g.fillStyle = "#6d8296";
        for (let y = 6; y < h; y += 16) for (let x = 5; x < w; x += 15) g.fillRect(x, y, 9, 9);
      }, [1, 1]);
      const blockMat = new THREE.MeshStandardMaterial({ map: winTex, roughness: 0.9 });
      const geo = new THREE.BoxGeometry(1, 1, 1);
      for (let bx = -110; bx <= 110; bx += 24) for (let bz = -110; bz <= 110; bz += 24) {
        if (Math.abs(bx) < 41 && Math.abs(bz) < 41) continue;
        if (Math.abs(bx) < 41 || Math.abs(bz) < 41) { if (rnd() < 0.5) continue; }
        if (Math.abs(Math.abs(bx) - 110) < 2 && rnd() < 0.3) continue;
        const h = 8 + Math.pow(rnd(), 2) * 55, w = 12 + rnd() * 8, d = 12 + rnd() * 8;
        const m = new THREE.Mesh(geo, blockMat.clone());
        m.material.map = winTex.clone(); m.material.map.needsUpdate = true; m.material.map.repeat.set(Math.round(w / 6), Math.round(h / 6));
        m.material.color.setHSL(0.08 + rnd() * 0.08, 0.1, 0.78 + rnd() * 0.12);
        m.scale.set(w, h, d); m.position.set(bx, h / 2, bz); m.castShadow = true; m.receiveShadow = true;
        envGroup.add(m);
      }
      addTrees([[-30, -30], [30, -30], [-30, 30], [30, 30], [-30, 0], [30, 0], [0, -30], [0, 30], [-30, 15], [30, -15]], 0, rnd);
    } else {
      const S = site.span * B;
      const bankMat = [new THREE.MeshStandardMaterial({ color: 0x7b5d43, roughness: 1 }), new THREE.MeshStandardMaterial({ color: 0x7b5d43, roughness: 1 }),
        new THREE.MeshStandardMaterial({ color: 0x6c9a4a, roughness: 1 }), new THREE.MeshStandardMaterial({ color: 0x5e4733 }),
        new THREE.MeshStandardMaterial({ color: 0x7b5d43, roughness: 1 }), new THREE.MeshStandardMaterial({ color: 0x7b5d43, roughness: 1 })];
      for (const [x0, x1] of [[-150, 0], [S, S + 150]]) {
        const bank = new THREE.Mesh(new THREE.BoxGeometry(x1 - x0, 14, 300), bankMat);
        bank.position.set((x0 + x1) / 2, -7, 0); bank.receiveShadow = true; bank.castShadow = true; envGroup.add(bank);
        const road = new THREE.Mesh(new THREE.BoxGeometry(x1 - x0, 0.12, 8), new THREE.MeshStandardMaterial({ color: 0x3e4247, roughness: 0.9 }));
        road.position.set((x0 + x1) / 2, 0.06, 0); road.receiveShadow = true; envGroup.add(road);
      }
      const bed = new THREE.Mesh(new THREE.BoxGeometry(S, 6, 300), new THREE.MeshStandardMaterial({ color: 0xa79a7e, roughness: 1 }));
      bed.position.set(S / 2, -10, 0); bed.receiveShadow = true; envGroup.add(bed);
      const water = new THREE.Mesh(new THREE.PlaneGeometry(S, 300), new THREE.MeshStandardMaterial({ color: 0x3f7fa6, transparent: true, opacity: 0.72, roughness: 0.15, metalness: 0.1 }));
      water.rotation.x = -Math.PI / 2; water.position.set(S / 2, -5.4, 0); envGroup.add(water);
      envGroup.userData.water = water;
      const hillMat = new THREE.MeshStandardMaterial({ color: 0x8fae7f, roughness: 1, flatShading: true });
      for (let i = 0; i < 9; i++) {
        const hgt = 30 + rnd() * 50;
        const hill = new THREE.Mesh(new THREE.ConeGeometry(60 + rnd() * 60, hgt, 7), hillMat);
        hill.position.set(-200 + rnd() * (S + 400), hgt / 2 - 2, (rnd() < 0.5 ? -1 : 1) * (190 + rnd() * 80));
        envGroup.add(hill);
      }
      const trees = [];
      for (let i = 0; i < 26; i++) {
        const side = i % 2 ? -1 : 1, x = side < 0 ? -10 - rnd() * 60 : S + 10 + rnd() * 60, z = (rnd() - 0.5) * 120;
        if (Math.abs(z) > 8) trees.push([x, z]);
      }
      addTrees(trees, 0, rnd);
    }
    // build-area hint grid
    const grid = new THREE.Group();
    const lineMat = new THREE.LineBasicMaterial({ color: 0x24303d, transparent: true, opacity: 0.18 });
    const pts = [];
    const rules = W.siteRules(site);
    if (site.kind === "city") {
      for (let m = -6; m <= 6; m++) { pts.push(m * B, 0.03, -24, m * B, 0.03, 24, -24, 0.03, m * B, 24, 0.03, m * B); }
    } else {
      for (let i = -3; i <= site.span + 3; i++) {
        const y = i >= 0 && i <= site.span ? rules.bedLevel * H + 0.03 : 0.03;
        pts.push(i * B, i > 0 && i < site.span ? -6.95 : 0.03, -12, i * B, i > 0 && i < site.span ? -6.95 : 0.03, 12);
        void y;
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    grid.add(new THREE.LineSegments(g, lineMat));
    envGroup.add(grid);
  }

  function addTrees(list, y0, rnd) {
    const trunk = new THREE.MeshStandardMaterial({ color: 0x6b4f36, roughness: 1 });
    const leaf = new THREE.MeshStandardMaterial({ color: 0x4f8a45, roughness: 1, flatShading: true });
    for (const [x, z] of list) {
      const s = 0.8 + rnd() * 0.6;
      const t = new THREE.Mesh(new THREE.CylinderGeometry(0.2 * s, 0.3 * s, 3 * s, 6), trunk);
      t.position.set(x, y0 + 1.5 * s, z); t.castShadow = true; envGroup.add(t);
      const c = new THREE.Mesh(new THREE.IcosahedronGeometry(2.2 * s, 0), leaf);
      c.position.set(x, y0 + 4 * s, z); c.castShadow = true; envGroup.add(c);
    }
  }

  function mulberry(seed) {
    let a = seed >>> 0;
    return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }

  // ----------------------------------------------------------------------------------------------
  // Structure rendering
  // ----------------------------------------------------------------------------------------------
  const structGroup = new THREE.Group();
  scene.add(structGroup);
  const R = { members: null, slabs: null, glass: null, walls: null, pick: null, memberIdx: [], instMember: [], wallPanels: [], slabPanels: [], glassPanels: [], voxList: [] };
  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const tmpM = new THREE.Matrix4(), tmpC = new THREE.Color();

  function disposeStruct() {
    for (const k of ["members", "slabs", "glass", "walls", "pick"]) if (R[k]) { structGroup.remove(R[k]); R[k].dispose && R[k].dispose(); R[k] = null; }
    if (R.decks) { structGroup.remove(R.decks); R.decks = null; }
  }

  /** (Re)create instanced meshes for a model (lightModel shape). */
  function buildStructure(model) {
    disposeStruct();
    S.model = model;
    if (!model) return;
    const meta = model.meta;
    R.instMember = [];
    R.memberIdx = new Int32Array(meta.length).fill(-1);
    meta.forEach((md, m) => { if (!md.concrete) { R.memberIdx[m] = R.instMember.length; R.instMember.push(m); } });
    R.members = new THREE.InstancedMesh(unitBox, MAT.steel, Math.max(1, R.instMember.length));
    R.members.count = R.instMember.length;
    R.members.castShadow = true; R.members.receiveShadow = true;
    for (let i = 0; i < R.instMember.length; i++) R.members.setColorAt(i, tmpC.set(0x777777));
    structGroup.add(R.members);

    const floors = model.panels.slabs.filter((s) => s.kind !== "deck"), decks = model.panels.slabs.filter((s) => s.kind === "deck");
    R.slabPanels = floors; R.deckPanels = decks;
    R.slabs = new THREE.InstancedMesh(unitBox, MAT.slab, Math.max(1, floors.length)); R.slabs.count = floors.length;
    R.slabs.castShadow = true; R.slabs.receiveShadow = true; structGroup.add(R.slabs);
    R.decks = new THREE.InstancedMesh(unitBox, MAT.deck, Math.max(1, decks.length)); R.decks.count = decks.length;
    R.decks.castShadow = true; R.decks.receiveShadow = true; structGroup.add(R.decks);
    R.glassPanels = model.panels.glass;
    const homes = S.site.use === "residential";
    R.glass = new THREE.InstancedMesh(unitBox, homes ? MAT.home : MAT.glass, Math.max(1, R.glassPanels.length)); R.glass.count = R.glassPanels.length;
    R.glass.castShadow = homes; R.glass.receiveShadow = homes; structGroup.add(R.glass);
    R.wallPanels = model.panels.walls;
    R.walls = new THREE.InstancedMesh(unitBox, MAT.wall, Math.max(1, R.wallPanels.length)); R.walls.count = R.wallPanels.length;
    R.walls.castShadow = true; R.walls.receiveShadow = true;
    for (let i = 0; i < R.wallPanels.length; i++) R.walls.setColorAt(i, tmpC.set(0xffffff));
    structGroup.add(R.walls);
    // wall -> its two diagonal members (for colouring by load)
    const byKey = new Map(meta.map((md, m) => [md.key, m]));
    R.wallDiag = R.wallPanels.map((w) => (w.diag || []).map((k) => byKey.get(k)).filter((m) => m !== undefined));
    buildPickVoxels();
    updatePositions(0);
    updateColors();
  }

  function buildPickVoxels() {
    R.voxList = [...S.voxels.entries()].map(([k, sys]) => [...k.split(",").map(Number), sys]);
    R.pick = new THREE.InstancedMesh(unitBox, MAT.pick, Math.max(1, R.voxList.length));
    R.pick.count = R.voxList.length;
    R.voxList.forEach((v, i) => {
      tmpM.makeScale(B, H, B).setPosition((v[0] + 0.5) * B, (v[1] + 0.5) * H, (v[2] + 0.5) * B);
      R.pick.setMatrixAt(i, tmpM);
    });
    structGroup.add(R.pick);
  }

  /** Displaced node positions: static deflection (scaled) or the animated first mode. */
  function nodePositions(t) {
    const m = S.model, X = m.nodes, N = m.N;
    const P = new Float32Array(3 * N);
    for (let i = 0; i < 3 * N; i++) P[i] = X[i];
    const res = S.result && S.result.ok && S.result.model && S.result.model.N === N ? S.result : null;
    if (!res || S.view !== "structure") return P;
    let U = null, scale = 0;
    const height = Math.max(4, res.stats.height);
    if (S.sway && res.modeShape) {
      U = res.modeShape;
      let mx = 0;
      for (let i = 0; i < N; i++) mx = Math.max(mx, Math.hypot(U[6 * i], U[6 * i + 2]));
      const T = Math.max(0.3, res.period || 1);
      scale = mx > 0 ? ((0.025 * height) / mx) * Math.pow(10, S.exag - 1.5) * Math.sin((2 * Math.PI * t) / T) : 0;
    } else {
      U = res.disp[S.showCase === 3 ? (S.params.wind || !S.params.pga ? 1 : 2) : S.showCase];
      scale = exagFactor(res);
    }
    for (let i = 0; i < N; i++) for (let d = 0; d < 3; d++) P[3 * i + d] += U[6 * i + d] * scale;
    return P;
  }
  function exagFactor(res) {
    const U = res.disp[S.showCase === 3 ? (S.params.wind || !S.params.pga ? 1 : 2) : S.showCase];
    let mx = 0;
    for (let i = 0; i < U.length; i += 6) mx = Math.max(mx, Math.hypot(U[i], U[i + 1], U[i + 2]));
    if (!(mx > 0)) return 0;
    const auto = (0.03 * Math.max(8, res.stats.height)) / mx;
    return Math.max(1, auto * Math.pow(10, S.exag - 1.5));
  }

  function updatePositions(t) {
    const m = S.model;
    if (!m || !R.members) return;
    const P = nodePositions(t);
    const p = (id) => [P[3 * id], P[3 * id + 1], P[3 * id + 2]];
    const meta = m.meta;
    for (let i = 0; i < R.instMember.length; i++) {
      const md = meta[R.instMember[i]];
      const a = p(md.a), b = p(md.b);
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2], L = Math.hypot(dx, dy, dz) || 1e-6;
      const ax = Frame3D.localAxes(dx, dy, dz, L);
      let depth = md.role === "diaphragm" ? 0.001 : Math.max(0.12, md.d || 0.3), wid = md.role === "diaphragm" ? 0.001 : Math.max(0.1, md.bw || 0.2);
      if (md.role === "brace" && md.sys === "braced" && S.view === "architecture") { depth = Math.max(depth, 0.55); wid = Math.max(wid, 0.45); }
      const len = md.role === "column" ? L : Math.max(0.01, L - 0.05);
      tmpM.set(
        ax[0] * len, ax[3] * depth, ax[6] * wid, (a[0] + b[0]) / 2,
        ax[1] * len, ax[4] * depth, ax[7] * wid, (a[1] + b[1]) / 2,
        ax[2] * len, ax[5] * depth, ax[8] * wid, (a[2] + b[2]) / 2,
        0, 0, 0, 1);
      R.members.setMatrixAt(i, tmpM);
    }
    R.members.instanceMatrix.needsUpdate = true;
    const center = (ids) => { const c = [0, 0, 0]; for (const id of ids) { c[0] += P[3 * id] / ids.length; c[1] += P[3 * id + 1] / ids.length; c[2] += P[3 * id + 2] / ids.length; } return c; };
    R.slabPanels.forEach((s, i) => {
      const c = center(s.ids);
      tmpM.makeScale(B - 0.05, 0.22, B - 0.05).setPosition(c[0], c[1] - 0.12, c[2]);
      R.slabs.setMatrixAt(i, tmpM);
    });
    R.slabs.instanceMatrix.needsUpdate = true;
    R.deckPanels.forEach((s, i) => {
      const c = center(s.ids);
      tmpM.makeScale(B - 0.02, 0.35, B + 0.6).setPosition(c[0], c[1] + 0.05, c[2]);
      R.decks.setMatrixAt(i, tmpM);
    });
    R.decks.instanceMatrix.needsUpdate = true;
    const q = new THREE.Quaternion(), yAxis = new THREE.Vector3(0, 1, 0), sc = new THREE.Vector3(), pos = new THREE.Vector3();
    R.glassPanels.forEach((g, i) => {
      const c = center(g.ids);
      q.setFromAxisAngle(yAxis, g.normal[0] !== 0 ? Math.PI / 2 : 0);
      const off = g.sys === "braced" ? -0.45 : 0.25; // braced facades: glass sits behind the exterior X-braces
      pos.set(c[0] + g.normal[0] * off, c[1], c[2] + g.normal[1] * off);
      sc.set(B - 0.08, H - 0.06, 0.06);
      tmpM.compose(pos, q, sc);
      R.glass.setMatrixAt(i, tmpM);
    });
    R.glass.instanceMatrix.needsUpdate = true;
    R.wallPanels.forEach((w, i) => {
      const c = center(w.ids);
      const ax = Math.abs(P[3 * w.ids[0]] - P[3 * w.ids[1]]) < 0.5; // face normal along x
      q.setFromAxisAngle(yAxis, ax ? Math.PI / 2 : 0);
      pos.set(c[0], c[1], c[2]);
      sc.set(B + 0.25, H - 0.02, 0.3);
      tmpM.compose(pos, q, sc);
      R.walls.setMatrixAt(i, tmpM);
    });
    R.walls.instanceMatrix.needsUpdate = true;
  }

  const RAMP = [[0, [127, 147, 166]], [0.45, [63, 174, 106]], [0.75, [242, 179, 61]], [0.95, [229, 83, 61]], [1.0, [155, 20, 38]]];
  function utilColor(u) {
    if (!(u < 1)) return tmpC.setRGB(155 / 255, 20 / 255, 38 / 255).convertSRGBToLinear();
    for (let i = 1; i < RAMP.length; i++) if (u <= RAMP[i][0]) {
      const [t0, c0] = RAMP[i - 1], [t1, c1] = RAMP[i], t = (u - t0) / (t1 - t0);
      return tmpC.setRGB((c0[0] + (c1[0] - c0[0]) * t) / 255, (c0[1] + (c1[1] - c0[1]) * t) / 255, (c0[2] + (c1[2] - c0[2]) * t) / 255).convertSRGBToLinear();
    }
    return tmpC.set(0x9b1426);
  }
  function currentUtil() {
    const r = S.result;
    if (!r || !r.ok || !S.model || r.model.meta.length !== S.model.meta.length) return null;
    return S.showCase === 3 ? r.util : r.utilCase[S.showCase];
  }

  function updateColors() {
    if (!S.model || !R.members) return;
    const structural = S.view === "structure";
    const u = structural ? currentUtil() : null;
    const meta = S.model.meta;
    for (let i = 0; i < R.instMember.length; i++) {
      const md = meta[R.instMember[i]];
      if (u) utilColor(u[R.instMember[i]]);
      else tmpC.set(structural ? 0x9aa6b2 : ARCH_COLORS[md.sys] || 0x6f7b88);
      R.members.setColorAt(i, tmpC);
    }
    R.members.instanceColor.needsUpdate = true;
    R.wallPanels.forEach((w, i) => {
      if (u && R.wallDiag[i].length) utilColor(Math.max(...R.wallDiag[i].map((m) => u[m])));
      else tmpC.set(0xffffff);
      R.walls.setColorAt(i, tmpC);
    });
    if (R.walls.instanceColor) R.walls.instanceColor.needsUpdate = true;
    MAT.wall.map = structural ? null : concreteTex; MAT.wall.needsUpdate = true;
    MAT.wall.transparent = structural; MAT.wall.opacity = structural ? 0.75 : 1;
    R.glass.visible = !structural;
    MAT.slab.transparent = structural; MAT.slab.opacity = structural ? 0.35 : 1; MAT.slab.depthWrite = !structural;
    $("legend").classList.toggle("hidden", !structural);
  }

  // ----------------------------------------------------------------------------------------------
  // Picking and building
  // ----------------------------------------------------------------------------------------------
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  const ghost = new THREE.Mesh(unitBox, MAT.ghost);
  const ghostEdges = new THREE.LineSegments(new THREE.EdgesGeometry(unitBox), new THREE.LineBasicMaterial({ color: 0x1f5f3a }));
  ghost.add(ghostEdges); ghost.visible = false; ghost.renderOrder = 2;
  scene.add(ghost);
  const failMarker = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: 0xd23c3c, transparent: true, opacity: 0.6 }));
  failMarker.visible = false; scene.add(failMarker);

  function setRay(cx, cy) {
    const r = canvas.getBoundingClientRect();
    ndc.set(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
  }

  /** What would a click do here? Returns {cell:[i,j,k], existing:bool} or null. */
  function targetAt(cx, cy) {
    setRay(cx, cy);
    const rules = W.siteRules(S.site);
    let best = null;
    if (R.pick && R.pick.count) {
      const hit = ray.intersectObject(R.pick)[0];
      if (hit && hit.instanceId != null) {
        const v = R.voxList[hit.instanceId];
        const n = hit.face.normal;
        if (S.tool === "add") {
          const c = [v[0] + Math.round(n.x), v[1] + Math.round(n.y), v[2] + Math.round(n.z)];
          best = { cell: c, dist: hit.distance };
        } else best = { cell: [v[0], v[1], v[2]], existing: true, dist: hit.distance };
      }
    }
    if (S.tool === "add") {
      const levels = S.site.kind === "river" ? [0, rules.bedLevel] : [0];
      for (const lv of levels) {
        const y = lv * H;
        const t = (y - ray.ray.origin.y) / ray.ray.direction.y;
        if (!(t > 0)) continue;
        const p = ray.ray.origin.clone().addScaledVector(ray.ray.direction, t);
        const i = Math.floor(p.x / B), k = Math.floor(p.z / B);
        if (rules.floorLevel(i) !== lv || !rules.canBuild(i, lv, k)) continue;
        if (!best || t < best.dist) best = { cell: [i, lv, k], dist: t };
      }
    }
    if (!best) return null;
    const [i, j, k] = best.cell;
    if (S.tool === "add" && (!rules.canBuild(i, j, k) || S.voxels.has(W.vkey(i, j, k)))) return null;
    return best;
  }

  function hoverAt(cx, cy) {
    const t = targetAt(cx, cy);
    if (t) {
      const [i, j, k] = t.cell;
      ghost.visible = true;
      ghost.scale.set(B + 0.1, H + 0.1, B + 0.1);
      ghost.position.set((i + 0.5) * B, (j + 0.5) * H, (k + 0.5) * B);
      const col = S.tool === "add" ? W.SYSTEMS[S.sys].color : S.tool === "remove" ? "#d23c3c" : W.SYSTEMS[S.sys].color;
      MAT.ghost.color.set(col);
      ghostEdges.material.color.set(S.tool === "remove" ? "#7a1010" : "#1d2733");
    } else ghost.visible = false;
    // member tooltip in Structure view
    if (S.view === "structure" && R.members && S.result && S.result.ok) {
      setRay(cx, cy);
      const hit = ray.intersectObject(R.members)[0];
      if (hit && hit.instanceId != null) return showTip(cx, cy, R.instMember[hit.instanceId]);
    }
    hideTip();
  }

  function clickAt(cx, cy, shift) {
    const t = targetAt(cx, cy);
    if (!t) return;
    const [i, j, k] = t.cell;
    const next = new Map(S.voxels);
    const rules = W.siteRules(S.site);
    if (S.tool === "add") {
      const n = shift ? 5 : 1;
      for (let s = 0; s < n; s++) if (rules.canBuild(i, j + s, k) && !next.has(W.vkey(i, j + s, k))) next.set(W.vkey(i, j + s, k), S.sys);
    } else if (S.tool === "remove") next.delete(W.vkey(i, j, k));
    else if (S.tool === "paint") {
      if (shift) { for (const [key, sys] of next) { const [a, , c] = key.split(",").map(Number); if (a === i && c === k && sys !== S.sys) next.set(key, S.sys); } }
      else next.set(W.vkey(i, j, k), S.sys);
    }
    commit(next);
    hoverAt(cx, cy);
  }

  function commit(next) {
    S.undo.push(S.voxels);
    if (S.undo.length > 100) S.undo.shift();
    S.redo = [];
    S.voxels = next;
    changed();
  }

  function changed(cold) {
    store.set("voxels." + S.site.id, [...S.voxels.entries()]);
    $("undoBtn").disabled = !S.undo.length;
    $("redoBtn").disabled = !S.redo.length;
    // draw the new geometry immediately; colours and deflections follow when the analysis returns
    const list = voxelList();
    const m = list.length ? W.build(S.site, list, null) : null;
    buildStructure(m && !m.empty ? W.lightModel(m) : null);
    requestAnalysis(cold);
  }
  const voxelList = () => [...S.voxels.entries()].map(([k, sys]) => [...k.split(",").map(Number), sys]);

  // ----------------------------------------------------------------------------------------------
  // Analysis (Web Worker when available, main thread otherwise)
  // ----------------------------------------------------------------------------------------------
  let worker = null;
  try {
    worker = new Worker("worker.js");
    worker.onmessage = (e) => onResult(e.data.id, e.data.result);
    worker.onerror = (e) => { e.preventDefault && e.preventDefault(); worker = null; S.inFlight = false; requestAnalysis(true); };
  } catch (e) { worker = null; }

  function requestAnalysis(cold) {
    if (cold) S.cold = true;
    S.version++;
    if (S.inFlight) { S.pending = true; return; }
    send();
  }
  function send() {
    const id = S.version, cold = S.cold;
    S.cold = false; S.pending = false; S.inFlight = true;
    setStatus("Analysing…");
    const msg = { id, siteId: S.site.id, voxels: voxelList(), params: Object.assign({}, S.params), cold };
    if (worker) worker.postMessage(msg);
    else setTimeout(() => {
      if (cold) S.mainWarm = null;
      let r;
      try { r = W.analyze(S.site, msg.voxels, Object.assign({}, msg.params, { warmSizes: S.mainWarm })); } catch (err) { r = { ok: false, error: String(err) }; }
      if (r && r.sizes) S.mainWarm = r.sizes;
      onResult(id, r);
    }, 10);
  }
  function onResult(id, r) {
    S.inFlight = false;
    if (S.pending || id !== S.version) { send(); return; }
    S.result = r;
    S.failNode = -1;
    if (r && r.ok) {
      buildStructure(r.model); // sized members (thicknesses) come from the analysed model
      renderStats();
    } else if (r && r.empty) {
      renderStats();
    } else {
      S.failNode = r && r.failNode != null ? r.failNode : -1;
      renderStats();
    }
    updateHint();
  }

  // ----------------------------------------------------------------------------------------------
  // Panels
  // ----------------------------------------------------------------------------------------------
  function setStatus(t) { $("status").textContent = t; }
  const fmt = (v, d = 0) => (v == null || !isFinite(v) ? "–" : v.toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d }));

  function renderStats() {
    const r = S.result, el = $("stats");
    if (!r || r.empty) { el.innerHTML = `<div class="stat wide"><small>Nothing built yet</small><b>Click the ground to place a cube</b></div>`; setStatus(""); return; }
    if (!r.ok) {
      el.innerHTML = `<div class="stat wide"><small>Unstable</small><b class="bad">${r.error ? "Analysis error" : "Part of the structure isn't held up"}</b></div>`;
      setStatus("");
      return;
    }
    const st = r.stats;
    const uCls = st.maxUtil > 1 ? "bad" : st.maxUtil > 0.9 ? "warn" : "ok";
    const drift = st.wind.worstRatio, driftCls = drift > 1 / 400 ? "bad" : drift > 1 / 600 ? "warn" : "ok";
    const isBuilding = S.site.kind === "city";
    const roleName = { column: "column", beam: "beam", brace: "brace", wall: "concrete wall", diaphragm: "slab" }[st.worstRole] || st.worstRole;
    const items = [
      ["Height", fmt(st.height, 1) + " m", "From the lowest support to the top"],
      isBuilding && st.floors ? ["Floors", fmt(st.floors), ""] : isBuilding ? ["Cubes", fmt(st.cubes), "No floors: an open lattice"] : ["Span", fmt(S.site.span * B) + " m", ""],
      ["Steel", fmt(st.steelTonnes, 0) + " t", "Total steel in columns, beams and braces"],
      isBuilding && st.steelPerM2 ? ["Steel per m²", fmt(st.steelPerM2, 0) + " kg", "Steel per square metre of floor: the measure Fazlur Khan used to show that braced tubes beat frames for tall buildings"]
        : isBuilding ? ["Steel per m height", fmt((st.steelTonnes * 1000) / Math.max(1, st.height), 0) + " kg", "Steel per metre of height"]
        : ["Concrete", fmt(st.concreteM3, 0) + " m³", "Concrete in slabs, decks and walls"],
      ["Natural period", fmt(r.period, 2) + " s", "How long one full sway takes. Taller and more flexible means a longer period. Rule of thumb for buildings: about 0.1 s per storey"],
      ["Wind sway (top)", fmt(st.wind.top * 1000, 0) + " mm", "Sideways movement at the top under the wind load"],
      ["Storey drift", `<span class="${driftCls}">1/${fmt(1 / Math.max(1e-9, drift), 0)}</span>`, "Worst storey sway divided by storey height. Codes typically keep wind drift under about 1/400 so that facades and partitions don't crack"],
      ["Quake base shear", fmt(r.quake ? r.quake.V / 1000 : 0, 0) + " kN", "Total sideways force at the ground in the design earthquake (already reduced for ductile design)"],
      ["Peak member load", `<span class="${uCls}">${fmt(st.maxUtil * 100, 0)}%</span>`, "The hardest-working member as a share of its capacity (yield, buckling or wall shear)"],
      ["Governed by", `${roleName}, ${st.worstMode}`, "What limits the hardest-working member"],
    ];
    el.innerHTML = items.map(([k, v, t]) => `<div class="stat" title="${t}"><small>${k}</small><b>${v}</b></div>`).join("") +
      (st.failing ? `<div class="stat wide"><small>Overloaded members</small><b class="bad">${st.failing} over 100%. Turn on auto-size, or brace it</b></div>` : "") +
      `<div class="stat wide" title="Size of the 3D frame model"><small>Model</small><b style="font-size:12px">${fmt(st.cubes)} cubes · ${fmt(st.members)} members · ${fmt(st.joints * 6)} equations</b></div>`;
    setStatus(`${(r.ms / 1000).toFixed(2)} s`);
  }

  function updateHint() {
    let t = "";
    const r = S.result;
    if (!S.voxels.size) t = "Click the ground to place your first cube. Shift-click stacks five.";
    else if (r && !r.ok && !r.empty) t = "Some cubes aren't connected to the ground or a support. The red marker shows where it moves freely.";
    else if (S.tool === "add") t = `Adding ${W.SYSTEMS[S.sys].label}: click a face to attach a cube, shift-click to stack five. Drag to look around.`;
    else if (S.tool === "paint") t = `Painting ${W.SYSTEMS[S.sys].label}: click a cube, or shift-click to paint its whole column.`;
    else t = "Removing: click a cube to delete it.";
    $("hint").textContent = t;
  }

  function showTip(cx, cy, m) {
    const r = S.result, md = r.model.meta[m];
    const sys = W.SYSTEMS[md.sys] ? W.SYSTEMS[md.sys].short : md.sys;
    const u = (S.showCase === 3 ? r.util : r.utilCase[S.showCase])[m];
    const sec = md.cat === "tube" ? `tube, ${fmt(md.A * 1e4, 0)} cm²` : `I-section ${fmt(md.d * 1000, 0)} mm deep, ${fmt(md.A * 1e4, 0)} cm²`;
    const caseName = W.CASES[S.showCase === 3 ? r.govCase[m] : S.showCase];
    const tip = $("tip");
    tip.innerHTML = `<b>${sys} ${md.role}</b> · ${fmt(md.L, 1)} m<br>${sec}<br>Load: <b>${fmt(u * 100, 0)}%</b> (${r.mode[m] || ""}) in ${caseName.toLowerCase()}`;
    tip.style.display = "block";
    tip.style.left = Math.min(cx + 14, window.innerWidth - tip.offsetWidth - 8) + "px";
    tip.style.top = Math.max(8, cy - tip.offsetHeight - 10) + "px";
  }
  function hideTip() { $("tip").style.display = "none"; }

  function renderNotes() {
    const s = S.site;
    $("nPlace").textContent = s.place;
    $("nTitle").textContent = s.title;
    $("nInspired").textContent = s.inspired ? "Inspired by " + s.inspired : "";
    $("nBody").innerHTML = s.notes.map((p) => `<p>${p}</p>`).join("");
    $("nTry").textContent = s.tryThis;
    $("nLook").textContent = s.look;
    $("nLookWrap").classList.toggle("hidden", !s.look);
    $("myNotes").value = store.get("notes." + s.id, "");
    $("sitePlace").textContent = s.place;
    $("siteTitle").textContent = s.title;
  }

  function buildSystemButtons() {
    const g = $("systems");
    g.innerHTML = "";
    Object.entries(W.SYSTEMS).forEach(([key, s], idx) => {
      const b = document.createElement("button");
      b.className = "tool sysbtn"; b.dataset.sys = key;
      b.title = `${s.label} (${idx + 1}): ${s.desc}`;
      b.innerHTML = `<span class="sw" style="background:${s.color}"></span><span class="lbl">${s.short}</span>`;
      b.onclick = () => setSystem(key);
      g.appendChild(b);
    });
    setSystem(S.sys);
  }
  function setSystem(k) {
    S.sys = k;
    document.querySelectorAll("[data-sys]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.sys === k)));
    if (S.tool === "remove") setTool("add");
    updateHint();
  }
  function setTool(t) {
    S.tool = t;
    document.querySelectorAll("[data-tool]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tool === t)));
    updateHint();
  }
  function setView(v) {
    S.view = v;
    document.querySelectorAll("[data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === v)));
    updatePositions(performance.now() / 1000);
    updateColors();
    hideTip();
  }

  // ----------------------------------------------------------------------------------------------
  // Sites
  // ----------------------------------------------------------------------------------------------
  function loadSite(id, reset) {
    const site = W.SITES.find((s) => s.id === id) || W.SITES[0];
    S.site = site;
    store.set("site", site.id);
    const saved = reset ? null : store.get("voxels." + site.id, null);
    S.voxels = new Map(saved || site.preset().map((v) => [W.vkey(v[0], v[1], v[2]), v[3]]));
    S.undo = []; S.redo = []; S.result = null;
    buildEnvironment(site);
    renderNotes();
    frameCamera();
    changed(true);
  }
  function frameCamera() {
    let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const k of S.voxels.keys()) {
      const [i, j, kk] = k.split(",").map(Number);
      lo = [Math.min(lo[0], i * B), Math.min(lo[1], j * H), Math.min(lo[2], kk * B)];
      hi = [Math.max(hi[0], (i + 1) * B), Math.max(hi[1], (j + 1) * H), Math.max(hi[2], (kk + 1) * B)];
    }
    if (!isFinite(lo[0])) { lo = [-12, 0, -12]; hi = [12, 12, 12]; if (S.site.kind === "river") { lo[0] = 0; hi[0] = S.site.span * B; } }
    const size = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
    orbit.target.set((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) * 0.45, (lo[2] + hi[2]) / 2);
    orbit.r = size * 1.9 + 25;
    orbit.theta = S.site.kind === "river" ? 1.15 : 0.75;
    orbit.phi = S.site.kind === "river" ? 1.2 : 1.12;
    applyCamera();
  }
  function openSites() {
    const grid = $("sitesGrid");
    grid.innerHTML = "";
    for (const s of W.SITES) {
      const b = document.createElement("button");
      b.className = "site" + (s.id === S.site.id ? " current" : "");
      b.innerHTML = `<small>${s.place}</small><b>${s.title}</b><span>${s.inspired || s.notes[0]}</span>`;
      b.onclick = () => { $("sitesDlg").classList.add("hidden"); loadSite(s.id); };
      grid.appendChild(b);
    }
    $("sitesDlg").classList.remove("hidden");
  }

  // ----------------------------------------------------------------------------------------------
  // Controls wiring
  // ----------------------------------------------------------------------------------------------
  function windName(v) { return v === 0 ? "calm" : v < 11 ? "breeze" : v < 17 ? "strong wind" : v < 25 ? "gale" : v < 33 ? "storm" : v < 50 ? "hurricane" : "super typhoon"; }
  function quakeName(a) { return a === 0 ? "none" : a < 0.1 ? "light" : a < 0.25 ? "strong" : a < 0.4 ? "severe" : "extreme"; }
  function dirName(d) { return ["east", "south-east", "south", "south-west", "west", "north-west", "north", "north-east"][Math.round(d / 45) % 8]; }
  function syncLoadLabels() {
    $("windLbl").textContent = `${S.params.wind} m/s · ${windName(S.params.wind)}`;
    $("pgaLbl").textContent = `${S.params.pga.toFixed(2)} g · ${quakeName(S.params.pga)}`;
    $("dirLbl").textContent = `toward the ${dirName(S.params.dir)}`;
    const r = S.result;
    $("exagLbl").textContent = r && r.ok ? (S.sway ? "sway ×" + Math.pow(10, S.exag - 1.5).toFixed(1) : "×" + fmt(exagFactor(r), 0)) : "";
  }
  let loadTimer = null;
  function onLoadInput(key, el, num) {
    el.addEventListener("input", () => {
      S.params[key] = num(el.value);
      syncLoadLabels();
      clearTimeout(loadTimer);
      loadTimer = setTimeout(() => requestAnalysis(true), 250);
    });
  }
  onLoadInput("wind", $("wind"), Number);
  onLoadInput("pga", $("pga"), Number);
  onLoadInput("dir", $("dir"), Number);
  $("autosize").addEventListener("change", (e) => { S.params.autosize = e.target.checked; requestAnalysis(true); });
  $("sway").addEventListener("change", (e) => { S.sway = e.target.checked; if (S.sway && S.view !== "structure") setView("structure"); updatePositions(0); syncLoadLabels(); });
  $("exag").addEventListener("input", (e) => { S.exag = Number(e.target.value); updatePositions(performance.now() / 1000); syncLoadLabels(); });
  document.querySelectorAll("[data-case]").forEach((b) => b.addEventListener("click", () => {
    S.showCase = Number(b.dataset.case);
    document.querySelectorAll("[data-case]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    if (S.view !== "structure") setView("structure");
    updatePositions(performance.now() / 1000); updateColors(); syncLoadLabels();
  }));
  document.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));
  document.querySelectorAll("[data-tool]").forEach((b) => b.addEventListener("click", () => setTool(b.dataset.tool)));
  $("undoBtn").onclick = () => { if (!S.undo.length) return; S.redo.push(S.voxels); S.voxels = S.undo.pop(); changed(); };
  $("redoBtn").onclick = () => { if (!S.redo.length) return; S.undo.push(S.voxels); S.voxels = S.redo.pop(); changed(); };
  $("resetBtn").onclick = () => commit(new Map(S.site.preset().map((v) => [W.vkey(v[0], v[1], v[2]), v[3]])));
  $("clearBtn").onclick = () => commit(new Map());
  $("siteBtn").onclick = openSites;
  $("helpBtn").onclick = () => $("helpDlg").classList.remove("hidden");
  $("notesBtn").onclick = () => { $("notes").classList.toggle("open"); $("side").classList.remove("open"); };
  $("sideBtn").onclick = () => { $("side").classList.toggle("open"); $("notes").classList.remove("open"); };
  $("myNotes").addEventListener("input", (e) => store.set("notes." + S.site.id, e.target.value));
  document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => b.closest(".overlay").classList.add("hidden")));
  document.querySelectorAll(".overlay").forEach((o) => o.addEventListener("click", (e) => { if (e.target === o) o.classList.add("hidden"); }));
  window.addEventListener("keydown", (e) => {
    if (/TEXTAREA|INPUT/.test(e.target.tagName)) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === "z") { e.preventDefault(); (e.shiftKey ? $("redoBtn") : $("undoBtn")).click(); return; }
    if ((e.ctrlKey || e.metaKey) && k === "y") { e.preventDefault(); $("redoBtn").click(); return; }
    if (k === "a") setTool("add"); else if (k === "p") setTool("paint"); else if (k === "r") setTool("remove");
    else if (k === "v") setView(S.view === "architecture" ? "structure" : "architecture");
    else if (/^[1-5]$/.test(k)) setSystem(Object.keys(W.SYSTEMS)[Number(k) - 1]);
    else if (k === "escape") document.querySelectorAll(".overlay").forEach((o) => o.classList.add("hidden"));
  });

  function resize() {
    const w = window.innerWidth, h = window.innerHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  window.addEventListener("resize", resize);

  // ----------------------------------------------------------------------------------------------
  // Loop
  // ----------------------------------------------------------------------------------------------
  function frame(now) {
    const t = now / 1000;
    if (S.sway && S.view === "structure" && S.result && S.result.ok) updatePositions(t);
    if (S.failNode >= 0 && S.model && S.failNode < S.model.N) {
      const X = S.model.nodes;
      failMarker.visible = true;
      failMarker.position.set(X[3 * S.failNode], X[3 * S.failNode + 1], X[3 * S.failNode + 2]);
      failMarker.scale.setScalar(1 + 0.3 * Math.sin(t * 6));
    } else failMarker.visible = false;
    if (envGroup && envGroup.userData.water) envGroup.userData.water.position.y = -5.4 + 0.05 * Math.sin(t * 0.8);
    renderer.render(scene, camera);
    requestAnimationFrame(frame);
  }

  // boot
  resize();
  buildSystemButtons();
  setTool("add");
  syncLoadLabels();
  loadSite(store.get("site", W.SITES[0].id));
  if (!store.get("seenHelp", false)) { $("helpDlg").classList.remove("hidden"); store.set("seenHelp", true); }
  window.Wanderspan = { S, loadSite, setView, requestAnalysis, orbit, applyCamera }; // for debugging / tests
  requestAnimationFrame(frame);
  setInterval(syncLoadLabels, 500);
})();
