/* ══════════════════════════════════════════════════════════════════════════════
   초능력 체스 · 3D 렌더러 (Three.js r160)
   ──────────────────────────────────────────────────────────────────────────────
   index.html 의 게임 로직(S · ui · render · onCellTap · AI · 되돌리기)은 그대로 두고
   그 위에 3D 체스판 · 기물 · 이펙트만 얹는다.

   · render() 가 끝날 때마다 CHESS3D.sync() 가 호출되어 3D 화면을 상태에 맞춘다.
   · 보드 위의 DOM 칸(.sq)은 투명한 입력 레이어로 남고, 탭 판정은 3D 레이캐스트로
     처리한다(드래그 회전·핀치 확대와 8px 임계값으로 구분).
   · THREE 또는 WebGL 이 없으면 아무 것도 하지 않고 기존 2D 보드가 그대로 보인다.
   ══════════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const T = window.THREE;
  const boardEl = document.getElementById('board');
  if (!T || !boardEl) { console.warn('[chess3d] 비활성 (THREE 없음) · 2D 보드 유지'); return; }

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const REDUCE = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const TILE_TOP = 0.12;                 // 기물이 놓이는 바닥 높이
  const HALF = 4.7;                      // 테두리까지 포함한 보드 반폭

  /* ── 렌더러 ───────────────────────────────────────────────────────────── */
  const canvas = document.createElement('canvas');
  canvas.id = 'gl3d';
  boardEl.insertBefore(canvas, boardEl.firstChild);

  let renderer;
  try {
    renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
  } catch (err) {
    console.warn('[chess3d] WebGL 초기화 실패 · 2D 보드 유지', err);
    canvas.remove();
    return;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  if (T.SRGBColorSpace) renderer.outputColorSpace = T.SRGBColorSpace;
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;

  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(40, 1, 0.1, 160);
  const target = new T.Vector3(0, TILE_TOP, 0);

  /* ── 환경 조명(금속 재질용 IBL) ───────────────────────────────────────── */
  (function buildEnv() {
    const c = document.createElement('canvas'); c.width = 256; c.height = 128;
    const g = c.getContext('2d');
    const grd = g.createLinearGradient(0, 0, 0, 128);
    grd.addColorStop(0, '#2b2440');
    grd.addColorStop(0.42, '#14121d');
    grd.addColorStop(0.62, '#3b2c23');
    grd.addColorStop(1, '#0b0910');
    g.fillStyle = grd; g.fillRect(0, 0, 256, 128);
    const blob = (x, y, r, col, a) => {
      const rg = g.createRadialGradient(x, y, 0, x, y, r);
      rg.addColorStop(0, col); rg.addColorStop(1, 'rgba(0,0,0,0)');
      g.globalAlpha = a; g.fillStyle = rg;
      g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); g.globalAlpha = 1;
    };
    blob(74, 26, 48, '#fff2d2', 0.95);
    blob(198, 40, 36, '#a9d4ff', 0.7);
    blob(140, 100, 66, '#ffb066', 0.32);
    const tex = new T.CanvasTexture(c);
    tex.mapping = T.EquirectangularReflectionMapping;
    if (T.SRGBColorSpace) tex.colorSpace = T.SRGBColorSpace;
    try {
      const pmrem = new T.PMREMGenerator(renderer);
      scene.environment = pmrem.fromEquirectangular(tex).texture;
      pmrem.dispose();
    } catch (e) { /* 환경맵 실패해도 조명만으로 동작 */ }
    tex.dispose();
  })();

  /* ── 조명 ─────────────────────────────────────────────────────────────── */
  scene.add(new T.HemisphereLight(0xc8d8ff, 0x150f1e, 0.75));

  const key = new T.DirectionalLight(0xfff2da, 2.1);
  key.position.set(5.5, 11, 7.5);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.camera.left = -7.5; key.shadow.camera.right = 7.5;
  key.shadow.camera.top = 7.5; key.shadow.camera.bottom = -7.5;
  key.shadow.camera.near = 1; key.shadow.camera.far = 32;
  key.shadow.bias = -0.0009;
  key.shadow.normalBias = 0.02;
  key.shadow.radius = 2.4;
  scene.add(key);

  const rim = new T.DirectionalLight(0x7b8cff, 1.05);
  rim.position.set(-7, 5.5, -6.5);
  scene.add(rim);

  const fillLight = new T.PointLight(0xffd9a8, 22, 22, 2);
  fillLight.position.set(-2.5, 5.5, 3.5);
  scene.add(fillLight);

  /* ── 절차적 텍스처 ────────────────────────────────────────────────────── */
  function prng(seed) { let s = seed >>> 0; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296; }

  function woodTex(base, dark, light, seed, rep) {
    const N = 256, c = document.createElement('canvas'); c.width = c.height = N;
    const g = c.getContext('2d'), rnd = prng(seed);
    g.fillStyle = base; g.fillRect(0, 0, N, N);
    for (let i = 0; i < 82; i++) {
      const y0 = rnd() * N, amp = 2 + rnd() * 8, th = 0.8 + rnd() * 2.4;
      g.beginPath();
      g.strokeStyle = rnd() > 0.45 ? dark : light;
      g.globalAlpha = 0.05 + rnd() * 0.11; g.lineWidth = th;
      for (let x = 0; x <= N; x += 8) {
        const y = y0 + Math.sin((x / N) * 6.283 * (1 + rnd() * 0.02) + i * 0.7) * amp;
        if (x === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
    }
    g.globalAlpha = 1;
    const vg = g.createRadialGradient(N / 2, N / 2, N * 0.18, N / 2, N / 2, N * 0.78);
    vg.addColorStop(0, 'rgba(255,255,255,.07)'); vg.addColorStop(1, 'rgba(0,0,0,.30)');
    g.fillStyle = vg; g.fillRect(0, 0, N, N);
    const tex = new T.CanvasTexture(c);
    if (T.SRGBColorSpace) tex.colorSpace = T.SRGBColorSpace;
    tex.wrapS = tex.wrapT = T.RepeatWrapping;
    if (rep) tex.repeat.set(rep[0], rep[1]);
    tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
    return tex;
  }

  function tileTex(light) {
    const N = 256, c = document.createElement('canvas'); c.width = c.height = N;
    const g = c.getContext('2d'), rnd = prng(light ? 41 : 87);
    const gd = g.createLinearGradient(0, 0, N, N);
    if (light) { gd.addColorStop(0, '#F6E9CD'); gd.addColorStop(0.5, '#EAD8B3'); gd.addColorStop(1, '#DDC9A2'); }
    else { gd.addColorStop(0, '#4C3C33'); gd.addColorStop(0.5, '#3C302A'); gd.addColorStop(1, '#2F2621'); }
    g.fillStyle = gd; g.fillRect(0, 0, N, N);
    for (let i = 0; i < 34; i++) {
      const y0 = rnd() * N, amp = 3 + rnd() * 10;
      g.beginPath();
      g.strokeStyle = light ? 'rgba(120,88,52,.30)' : 'rgba(20,10,6,.55)';
      g.globalAlpha = 0.10 + rnd() * 0.16; g.lineWidth = 0.8 + rnd() * 1.8;
      for (let x = 0; x <= N; x += 10) {
        const y = y0 + Math.sin((x / N) * 6.283 * (1.4 + rnd() * 0.05) + i) * amp;
        if (x === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
    }
    g.globalAlpha = 1;
    /* 베벨: 위·왼쪽 밝게, 아래·오른쪽 어둡게 */
    g.lineWidth = 7;
    g.strokeStyle = light ? 'rgba(255,252,240,.75)' : 'rgba(255,235,205,.22)';
    g.beginPath(); g.moveTo(0, 4); g.lineTo(N, 4); g.moveTo(4, 0); g.lineTo(4, N); g.stroke();
    g.strokeStyle = light ? 'rgba(126,96,62,.40)' : 'rgba(0,0,0,.55)';
    g.beginPath(); g.moveTo(0, N - 4); g.lineTo(N, N - 4); g.moveTo(N - 4, 0); g.lineTo(N - 4, N); g.stroke();
    const tex = new T.CanvasTexture(c);
    if (T.SRGBColorSpace) tex.colorSpace = T.SRGBColorSpace;
    tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
    return tex;
  }

  /* ── 보드 ─────────────────────────────────────────────────────────────── */
  const boardRoot = new T.Group();
  scene.add(boardRoot);

  const frameMat = new T.MeshStandardMaterial({
    map: woodTex('#4A3323', '#2A1A10', '#6B4A2E', 11),
    color: 0xffffff, roughness: 0.62, metalness: 0.06, envMapIntensity: 0.8,
  });
  frameMat.map.repeat.set(3, 3);

  const plateMat = new T.MeshStandardMaterial({
    map: woodTex('#2A1D15', '#150C07', '#3D2A1B', 23),
    roughness: 0.8, metalness: 0.04,
  });
  plateMat.map.repeat.set(2, 2);

  const lightMat = new T.MeshStandardMaterial({ map: tileTex(true), roughness: 0.55, metalness: 0.05, envMapIntensity: 0.9 });
  const darkMat = new T.MeshStandardMaterial({ map: tileTex(false), roughness: 0.52, metalness: 0.08, envMapIntensity: 0.9 });

  const box = (w, h, d, mat, x, y, z) => {
    const m = new T.Mesh(new T.BoxGeometry(w, h, d), mat);
    m.position.set(x, y, z);
    m.castShadow = true; m.receiveShadow = true;
    boardRoot.add(m);
    return m;
  };

  /* 바닥 판 + 테두리 */
  box(9.44, 0.20, 9.44, plateMat, 0, -0.34, 0);           // 밑판
  box(8.02, 0.30, 8.02, plateMat, 0, -0.15, 0);           // 칸 받침(홈)
  box(9.44, 0.46, 0.72, frameMat, 0, -0.07, -4.36);       // 위 테두리
  box(9.44, 0.46, 0.72, frameMat, 0, -0.07, 4.36);        // 아래 테두리
  box(0.72, 0.46, 8.02, frameMat, -4.36, -0.07, 0);       // 왼 테두리
  box(0.72, 0.46, 8.02, frameMat, 4.36, -0.07, 0);        // 오른 테두리
  /* 테두리 모서리 장식 */
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const c = new T.Mesh(new T.CylinderGeometry(0.16, 0.16, 0.06, 18), new T.MeshStandardMaterial({ color: 0xC79A3E, metalness: 0.92, roughness: 0.3 }));
    c.position.set(sx * 4.36, 0.17, sz * 4.36);
    boardRoot.add(c);
  }

  /* 64칸 */
  const tiles = [];
  const tileGeo = new T.BoxGeometry(0.965, 0.12, 0.965);
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const light = ((r + c) & 1) === 0;
    const m = new T.Mesh(tileGeo, light ? lightMat : darkMat);
    m.position.set(c - 3.5, 0.06, r - 3.5);
    m.receiveShadow = true;
    m.userData.sq = r * 8 + c;
    boardRoot.add(m);
    tiles.push(m);
  }

  /* ── 좌표 라벨 (A~H · 1~8) ──────────────────────────────────────────── */
  (function labels() {
    const texCache = new Map();
    const mk = txt => {
      if (texCache.has(txt)) return texCache.get(txt);
      const N = 128, c = document.createElement('canvas'); c.width = c.height = N;
      const g = c.getContext('2d');
      g.clearRect(0, 0, N, N);
      g.font = '700 ' + Math.round(N * 0.62) + 'px Georgia, "Times New Roman", serif';
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillStyle = '#F0D9A6';
      g.shadowColor = 'rgba(0,0,0,.55)'; g.shadowBlur = 6;
      g.fillText(txt, N / 2, N / 2 + 4);
      const t = new T.CanvasTexture(c);
      if (T.SRGBColorSpace) t.colorSpace = T.SRGBColorSpace;
      texCache.set(txt, t);
      return t;
    };
    const mkMat = t => new T.MeshBasicMaterial({ map: t, transparent: true, depthWrite: false, side: T.DoubleSide, opacity: 0.92 });
    const matCache = new Map();
    const matOf = txt => { if (!matCache.has(txt)) matCache.set(txt, mkMat(mk(txt))); return matCache.get(txt); };
    const geo = new T.PlaneGeometry(0.40, 0.40);
    const files = 'ABCDEFGH';
    for (let i = 0; i < 8; i++) {
      const x = i - 3.5;
      const f = files[i];
      const a = new T.Mesh(geo, matOf(f));
      a.rotation.set(-Math.PI / 2, 0, 0); a.position.set(x, 0.169, 4.34); boardRoot.add(a);
      const b = new T.Mesh(geo, matOf(f));
      b.rotation.set(-Math.PI / 2, 0, Math.PI); b.position.set(x, 0.169, -4.34); boardRoot.add(b);
      const n = String(8 - i);
      const cw = new T.Mesh(geo, matOf(n));
      cw.rotation.set(-Math.PI / 2, 0, Math.PI / 2); cw.position.set(-4.34, 0.169, x); boardRoot.add(cw);
      const ce = new T.Mesh(geo, matOf(n));
      ce.rotation.set(-Math.PI / 2, 0, -Math.PI / 2); ce.position.set(4.34, 0.169, x); boardRoot.add(ce);
    }
  })();

  /* ── 기물 재질 ────────────────────────────────────────────────────────── */
  const MAT = {
    ivory: new T.MeshPhysicalMaterial({ color: 0xFAF0DC, roughness: 0.38, metalness: 0.08, clearcoat: 0.60, clearcoatRoughness: 0.30, envMapIntensity: 1.05 }),
    ebony: new T.MeshPhysicalMaterial({ color: 0x453B5C, roughness: 0.40, metalness: 0.30, clearcoat: 0.70, clearcoatRoughness: 0.26, envMapIntensity: 1.15 }),
    gold: new T.MeshStandardMaterial({ color: 0xD9A72E, roughness: 0.26, metalness: 0.95, envMapIntensity: 1.1 }),
    silver: new T.MeshStandardMaterial({ color: 0xA6B9D6, roughness: 0.22, metalness: 0.95, envMapIntensity: 1.1 }),
    eye: new T.MeshStandardMaterial({ color: 0x171019, roughness: 0.5, metalness: 0.1 }),
  };

  const PIECE_H = { p: 0.84, r: 0.88, n: 1.10, b: 1.23, q: 1.34, k: 1.50 };
  const PIECE_SCALE = new T.Vector3(1.17, 1.38, 1.17);

  function latheGeo(pts, seg) {
    return new T.LatheGeometry(pts.map(p => new T.Vector2(Math.max(p[0], 0.0008), p[1])), seg || 44);
  }
  function mesh(geo, mat, x, y, z) {
    const m = new T.Mesh(geo, mat);
    m.position.set(x || 0, y || 0, z || 0);
    m.castShadow = true; m.receiveShadow = true;
    return m;
  }
  function torus(r, tube, mat, y) {
    const m = new T.Mesh(new T.TorusGeometry(r, tube, 10, 40), mat);
    m.rotation.x = Math.PI / 2; m.position.y = y;
    m.castShadow = true; m.receiveShadow = true;
    return m;
  }

  /* 기물 한 벌 제작 (그룹) */
  function buildPiece(type, side) {
    const body = side === 'w' ? MAT.ivory : MAT.ebony;
    const acc = side === 'w' ? MAT.gold : MAT.silver;
    const outer = new T.Group();
    const g = new T.Group();
    g.scale.copy(PIECE_SCALE);
    outer.add(g);

    if (type === 'p') {
      g.add(mesh(latheGeo([[0, 0], [0.235, 0], [0.243, 0.026], [0.222, 0.052], [0.178, 0.082], [0.138, 0.125],
        [0.118, 0.19], [0.118, 0.245], [0.148, 0.278], [0.166, 0.298], [0.108, 0.322], [0.104, 0.338]]), body));
      g.add(torus(0.136, 0.016, acc, 0.352));
      g.add(mesh(new T.SphereGeometry(0.132, 28, 22), body, 0, 0.472, 0));
    }

    if (type === 'r') {
      g.add(mesh(latheGeo([[0, 0], [0.255, 0], [0.263, 0.03], [0.238, 0.06], [0.206, 0.095], [0.197, 0.16],
        [0.192, 0.34], [0.205, 0.378], [0.231, 0.408], [0.232, 0.452]]), body));
      g.add(torus(0.243, 0.017, acc, 0.452));
      g.add(mesh(new T.CylinderGeometry(0.232, 0.232, 0.10, 44), body, 0, 0.505, 0));
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        g.add(mesh(new T.BoxGeometry(0.082, 0.085, 0.075), body,
          Math.sin(a) * 0.185, 0.598, Math.cos(a) * 0.185));
      }
    }

    if (type === 'n') {
      g.add(mesh(latheGeo([[0, 0], [0.25, 0], [0.258, 0.03], [0.232, 0.06], [0.202, 0.09], [0.19, 0.12], [0.186, 0.165]]), body));
      g.add(torus(0.181, 0.015, acc, 0.166));
      const s = new T.Shape();
      s.moveTo(-0.10, 0.00);
      s.bezierCurveTo(-0.175, 0.155, -0.135, 0.335, -0.012, 0.405);
      s.lineTo(0.058, 0.455);
      s.lineTo(0.078, 0.625);          // 앞쪽 귀
      s.lineTo(0.142, 0.482);          // 뒤쪽 귀
      s.bezierCurveTo(0.245, 0.462, 0.335, 0.378, 0.352, 0.288);   // 이마 → 코
      s.bezierCurveTo(0.360, 0.238, 0.328, 0.212, 0.286, 0.214);   // 주둥이
      s.lineTo(0.152, 0.238);          // 턱
      s.bezierCurveTo(0.108, 0.224, 0.090, 0.182, 0.096, 0.112);   // 목
      s.lineTo(0.098, 0.00);
      s.closePath();
      const geo = new T.ExtrudeGeometry(s, { depth: 0.20, bevelEnabled: true, bevelSize: 0.022, bevelThickness: 0.022, bevelSegments: 2, curveSegments: 14 });
      geo.translate(0, 0, -0.10);
      const head = mesh(geo, body, 0, 0.158, 0);
      /* 말 머리는 옆모습이 보이도록 좌우를 향한다 (백=오른쪽, 흑=왼쪽) */
      head.rotation.y = side === 'w' ? 0 : Math.PI;
      for (const sz of [0.104, -0.104]) {
        head.add(mesh(new T.SphereGeometry(0.020, 10, 8), MAT.eye, 0.208, 0.448, sz));
      }
      g.add(head);
      /* 갈기 */
      const mane = mesh(new T.BoxGeometry(0.045, 0.30, 0.155), body, -0.105, 0.33, 0);
      mane.rotation.z = 0.22;
      g.add(mane);
    }

    if (type === 'b') {
      g.add(mesh(latheGeo([[0, 0], [0.24, 0], [0.248, 0.03], [0.222, 0.058], [0.178, 0.095], [0.142, 0.15],
        [0.122, 0.24], [0.113, 0.36], [0.12, 0.44], [0.152, 0.49], [0.178, 0.515], [0.108, 0.545], [0.098, 0.566]]), body));
      g.add(torus(0.104, 0.016, acc, 0.556));
      g.add(mesh(latheGeo([[0.03, 0.552], [0.128, 0.598], [0.146, 0.676], [0.132, 0.762], [0.096, 0.836], [0.048, 0.888], [0.0, 0.906]]), body));
      g.add(mesh(new T.SphereGeometry(0.048, 18, 14), acc, 0, 0.930, 0));
      const slit = mesh(new T.BoxGeometry(0.020, 0.13, 0.19), MAT.eye, 0.048, 0.762, 0);
      slit.rotation.set(0, 0, -0.60);
      g.add(slit);
    }

    if (type === 'q') {
      g.add(mesh(latheGeo([[0, 0], [0.262, 0], [0.270, 0.032], [0.242, 0.062], [0.196, 0.10], [0.158, 0.16],
        [0.140, 0.26], [0.128, 0.42], [0.134, 0.53], [0.168, 0.58], [0.212, 0.605], [0.148, 0.63], [0.126, 0.655]]), body));
      g.add(torus(0.132, 0.016, acc, 0.648));
      g.add(mesh(latheGeo([[0.126, 0.650], [0.196, 0.700], [0.238, 0.775], [0.243, 0.825], [0.196, 0.856], [0.110, 0.876], [0.0, 0.886]]), body));
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        const px = Math.sin(a) * 0.212, pz = Math.cos(a) * 0.212;
        g.add(mesh(new T.ConeGeometry(0.036, 0.10, 12), body, px, 0.928, pz));
        g.add(mesh(new T.SphereGeometry(0.026, 12, 10), acc, Math.sin(a) * 0.206, 0.808, Math.cos(a) * 0.206));
      }
      g.add(mesh(new T.SphereGeometry(0.050, 18, 14), acc, 0, 0.906, 0));
    }

    if (type === 'k') {
      /* 가장 높고 묵직한 기둥 + 왕관 십자가 */
      g.add(mesh(latheGeo([[0, 0], [0.268, 0], [0.276, 0.034], [0.248, 0.066], [0.20, 0.108], [0.165, 0.17],
        [0.148, 0.27], [0.136, 0.46], [0.142, 0.60], [0.176, 0.655], [0.218, 0.678], [0.152, 0.70], [0.132, 0.726]]), body));
      g.add(torus(0.138, 0.017, acc, 0.716));
      g.add(mesh(latheGeo([[0.132, 0.722], [0.198, 0.766], [0.212, 0.826], [0.186, 0.863], [0.108, 0.886], [0.0, 0.896]]), body));
      g.add(mesh(new T.BoxGeometry(0.052, 0.195, 0.052), acc, 0, 0.995, 0));
      g.add(mesh(new T.BoxGeometry(0.155, 0.050, 0.050), acc, 0, 1.010, 0));
    }

    return outer;
  }

  const protos = {};
  const protoFor = (t, c) => protos[t + c] || (protos[t + c] = buildPiece(t, c));

  /* ── 기물 배치 상태 ───────────────────────────────────────────────────── */
  const pieces = new Map();     // id → {grp, t, c, sq}
  const lostPieces = new Map(); // id → {sq, at}
  const sqPos = sq => ({ x: (sq & 7) - 3.5, z: (sq >> 3) - 3.5 });

  function addPiece(id, p, sq, fromSq) {
    const grp = protoFor(p.t, p.c).clone(true);
    grp.userData.pid = id;
    grp.traverse(o => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    const pos = sqPos(sq);
    grp.position.set(pos.x, TILE_TOP, pos.z);
    scene.add(grp);
    const rec = { grp, t: p.t, c: p.c, sq };
    pieces.set(id, rec);
    if (fromSq != null && fromSq !== sq) animMove(rec, fromSq, sq, p.t === 'n', false);
    else if (fromSq != null) popIn(grp);
    return rec;
  }

  function rebuild() {
    for (const [, rec] of pieces) scene.remove(rec.grp);
    pieces.clear();
    lostPieces.clear();
    for (let i = 0; i < 64; i++) {
      const p = S && S.b[i];
      if (p) addPiece(p.id, p, i, null);
    }
  }

  function syncPieces() {
    if (!S) return;
    const cur = new Map();
    for (let i = 0; i < 64; i++) { const p = S.b[i]; if (p) cur.set(p.id, { sq: i, p }); }
    let changes = 0;
    for (const [id, rec] of pieces) {
      const c = cur.get(id);
      if (!c || c.sq !== rec.sq || c.p.t !== rec.t) changes++;
    }
    for (const [id] of cur) if (!pieces.has(id)) changes++;
    if (changes > 6) { rebuild(); return; }

    for (const [id, rec] of Array.from(pieces)) {
      if (!cur.has(id)) {
        pieces.delete(id);
        lostPieces.set(id, { sq: rec.sq, at: performance.now() });
        animCapture(rec);
      }
    }
    for (const [id, c] of cur) {
      const rec = pieces.get(id);
      if (!rec) {
        const l = lostPieces.get(id);
        const from = l && performance.now() - l.at < 15000 ? l.sq : null;
        lostPieces.delete(id);
        addPiece(id, c.p, c.sq, from);
        continue;
      }
      if (rec.t !== c.p.t) {                       // 폰 승진
        scene.remove(rec.grp);
        pieces.delete(id);
        const nr = addPiece(id, c.p, c.sq, null);
        promotePop(nr.grp);
        continue;
      }
      if (rec.sq !== c.sq) {
        const lm = S.lastMove;
        const jump = !!(lm && lm.jump && lm.from === rec.sq && lm.to === c.sq);
        animMove(rec, rec.sq, c.sq, c.p.t === 'n', jump);
        rec.sq = c.sq;
      }
    }
  }

  /* ── 트윈 ─────────────────────────────────────────────────────────────── */
  const tweens = [];
  const easeOut = k => 1 - Math.pow(1 - k, 3);
  const easeInOut = k => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);

  function tween(dur, onUpdate, onDone) {
    if (REDUCE) { try { onUpdate(1); } catch (e) {} if (onDone) onDone(); return; }
    tweens.push({ t0: performance.now(), dur, onUpdate, onDone });
  }

  function animMove(rec, from, to, isKnight, isJump) {
    const a = sqPos(from), b = sqPos(to);
    const arc = isKnight || isJump;
    const dur = arc ? 380 : 255;
    const lift = arc ? 0.95 : 0.10;
    const g = rec.grp;
    const baseRot = g.rotation.y;
    tween(dur, e => {
      const x = a.x + (b.x - a.x) * e;
      const z = a.z + (b.z - a.z) * e;
      const y = Math.sin(Math.PI * e) * lift;
      g.position.set(x, TILE_TOP + y, z);
      if (arc) g.rotation.y = baseRot + Math.sin(Math.PI * e) * 0.35;
    }, () => {
      g.position.set(b.x, TILE_TOP, b.z);
      g.rotation.y = baseRot;
    });
  }

  function animCapture(rec) {
    const g = rec.grp, p0 = g.position.clone();
    const dir = rec.c === 'w' ? 1 : -1;
    tween(420, e => {
      g.rotation.z = e * 1.42 * dir;
      g.position.set(p0.x + e * 0.12, TILE_TOP - e * 0.55, p0.z + e * 0.10);
      const s = 1 - e * 0.30;
      g.scale.setScalar(s);
    }, () => { scene.remove(g); });
  }

  function popIn(g) {
    tween(220, e => { const s = 0.55 + 0.45 * e; g.scale.setScalar(s); },
      () => g.scale.setScalar(1));
  }
  function promotePop(g) {
    tween(320, e => { const s = 1 + Math.sin(Math.PI * e) * 0.22; g.scale.setScalar(s); },
      () => g.scale.setScalar(1));
  }

  /* ── 배지(스프라이트) ─────────────────────────────────────────────────── */
  const badgeMats = new Map();
  function badgeMat(key, draw) {
    if (badgeMats.has(key)) return badgeMats.get(key);
    const N = 128, c = document.createElement('canvas'); c.width = c.height = N;
    const g = c.getContext('2d');
    g.clearRect(0, 0, N, N);
    draw(g, N);
    const tex = new T.CanvasTexture(c);
    if (T.SRGBColorSpace) tex.colorSpace = T.SRGBColorSpace;
    const mat = new T.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, depthTest: true });
    badgeMats.set(key, mat);
    return mat;
  }
  const badge = (key, draw, size) => {
    const sp = new T.Sprite(badgeMat(key, draw));
    sp.scale.set(size, size, 1);
    sp.renderOrder = 6;
    return sp;
  };

  const DRAW = {
    aim(g, N) {
      const c = N / 2;
      g.fillStyle = 'rgba(255,120,20,.96)';
      g.beginPath(); g.arc(c, c, N * 0.40, 0, 7); g.fill();
      g.strokeStyle = 'rgba(40,16,0,.85)'; g.lineWidth = N * 0.05;
      g.beginPath(); g.arc(c, c, N * 0.40, 0, 7); g.stroke();
      g.strokeStyle = '#FFF6E8'; g.lineWidth = N * 0.055;
      g.beginPath(); g.arc(c, c, N * 0.21, 0, 7); g.stroke();
      g.fillStyle = '#FFF6E8';
      g.beginPath(); g.arc(c, c, N * 0.075, 0, 7); g.fill();
      g.strokeStyle = '#FFF6E8'; g.lineWidth = N * 0.05;
      g.beginPath();
      g.moveTo(c, N * 0.10); g.lineTo(c, N * 0.23);
      g.moveTo(c, N * 0.77); g.lineTo(c, N * 0.90);
      g.moveTo(N * 0.10, c); g.lineTo(N * 0.23, c);
      g.moveTo(N * 0.77, c); g.lineTo(N * 0.90, c);
      g.stroke();
    },
    danger(g, N) {
      const c = N / 2;
      g.fillStyle = 'rgba(176,20,52,.95)';
      g.beginPath(); g.arc(c, c, N * 0.40, 0, 7); g.fill();
      g.strokeStyle = 'rgba(255,190,200,.9)'; g.lineWidth = N * 0.045;
      g.beginPath(); g.arc(c, c, N * 0.40, 0, 7); g.stroke();
      g.fillStyle = '#FFF1F4';
      g.fillRect(c - N * 0.035, N * 0.24, N * 0.07, N * 0.30);
      g.beginPath(); g.arc(c, N * 0.70, N * 0.045, 0, 7); g.fill();
    },
    beam(g, N) {
      const c = N / 2;
      g.fillStyle = 'rgba(20,150,190,.95)';
      g.beginPath(); g.arc(c, c, N * 0.40, 0, 7); g.fill();
      g.strokeStyle = 'rgba(200,250,255,.9)'; g.lineWidth = N * 0.045;
      g.beginPath(); g.arc(c, c, N * 0.40, 0, 7); g.stroke();
      g.fillStyle = '#EAFFFF';
      g.beginPath();
      g.moveTo(N * 0.56, N * 0.18); g.lineTo(N * 0.30, N * 0.55); g.lineTo(N * 0.47, N * 0.55);
      g.lineTo(N * 0.40, N * 0.84); g.lineTo(N * 0.70, N * 0.44); g.lineTo(N * 0.51, N * 0.44);
      g.closePath(); g.fill();
    },
    jump(g, N) {
      const c = N / 2;
      g.fillStyle = 'rgba(214,150,20,.95)';
      g.beginPath(); g.arc(c, c, N * 0.40, 0, 7); g.fill();
      g.strokeStyle = 'rgba(60,32,0,.8)'; g.lineWidth = N * 0.045;
      g.beginPath(); g.arc(c, c, N * 0.40, 0, 7); g.stroke();
      g.fillStyle = '#3B2600';
      g.beginPath();
      g.moveTo(N * 0.22, N * 0.64); g.lineTo(N * 0.30, N * 0.30); g.lineTo(N * 0.42, N * 0.48);
      g.lineTo(N * 0.50, N * 0.26); g.lineTo(N * 0.60, N * 0.48); g.lineTo(N * 0.72, N * 0.30);
      g.lineTo(N * 0.79, N * 0.64); g.closePath(); g.fill();
    },
    ttl(g, N, n) {
      const c = N / 2;
      g.fillStyle = 'rgba(28,22,38,.92)';
      g.beginPath(); g.arc(c, c, N * 0.34, 0, 7); g.fill();
      g.strokeStyle = 'rgba(240,230,200,.85)'; g.lineWidth = N * 0.05;
      g.beginPath(); g.arc(c, c, N * 0.34, 0, 7); g.stroke();
      g.fillStyle = '#FDF3D8';
      g.font = '700 ' + Math.round(N * 0.40) + 'px sans-serif';
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(String(n), c, c + N * 0.02);
    },
  };

  /* ── 표시용 공용 지오메트리·재질 ──────────────────────────────────────── */
  const MARK = {
    glowGeo: new T.PlaneGeometry(0.93, 0.93),
    dotGeo: new T.CylinderGeometry(0.105, 0.13, 0.05, 22),
    ringGeo: new T.TorusGeometry(0.30, 0.033, 8, 36),
    ringThin: new T.TorusGeometry(0.40, 0.024, 8, 40),
    ringBig: new T.TorusGeometry(0.455, 0.030, 8, 44),
    ringFaint: new T.TorusGeometry(0.34, 0.018, 8, 36),
    discGeo: new T.CircleGeometry(0.46, 40),
  };
  const glowMat = (color, op) => new T.MeshBasicMaterial({
    color, transparent: true, opacity: op, blending: T.AdditiveBlending,
    depthWrite: false, side: T.DoubleSide,
  });
  const ringMat = color => new T.MeshBasicMaterial({ color, transparent: true, opacity: 0.95, depthWrite: false });

  const markRoot = new T.Group();
  scene.add(markRoot);
  let pulsers = [];
  let tempMats = [];

  function clearMarksGroup() {
    for (let i = markRoot.children.length - 1; i >= 0; i--) markRoot.remove(markRoot.children[i]);
    for (const m of tempMats) { try { m.dispose(); } catch (e) {} }
    tempMats = [];
    pulsers = [];
  }

  function glowAt(sq, color, op, pulse) {
    const p = sqPos(sq);
    const mat = glowMat(color, op);
    tempMats.push(mat);
    const m = new T.Mesh(MARK.glowGeo, mat);
    m.rotation.x = -Math.PI / 2;
    m.position.set(p.x, TILE_TOP + 0.006, p.z);
    m.renderOrder = 2;
    markRoot.add(m);
    if (pulse) pulsers.push({ mat: m.material, base: op, sp: 2.6, ph: 0 });
    return m;
  }
  function ringAt(sq, color, r, thin, y) {
    const p = sqPos(sq);
    const geo = r === 'big' ? MARK.ringBig : thin ? MARK.ringThin : MARK.ringGeo;
    const mat = ringMat(color);
    tempMats.push(mat);
    const m = new T.Mesh(geo, mat);
    m.rotation.x = Math.PI / 2;
    m.position.set(p.x, TILE_TOP + (y || 0.02), p.z);
    m.renderOrder = 3;
    markRoot.add(m);
    return m;
  }
  function dotAt(sq, color) {
    const p = sqPos(sq);
    const mat = new T.MeshBasicMaterial({ color, transparent: true, opacity: 0.95 });
    tempMats.push(mat);
    const m = new T.Mesh(MARK.dotGeo, mat);
    m.position.set(p.x, TILE_TOP + 0.03, p.z);
    m.renderOrder = 3;
    markRoot.add(m);
    pulsers.push({ mat, base: 0.92, sp: 3.1, ph: 0 });
    return m;
  }
  const dashGeo = new T.BoxGeometry(0.085, 0.012, 0.042);
  function dashedRingAt(sq, color) {
    const p = sqPos(sq);
    const mat = ringMat(color);
    tempMats.push(mat);
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      const m = new T.Mesh(dashGeo, mat);
      m.position.set(p.x + Math.sin(a) * 0.40, TILE_TOP + 0.02, p.z + Math.cos(a) * 0.40);
      m.rotation.y = a;
      m.renderOrder = 3;
      markRoot.add(m);
    }
  }
  function badgeAt(sq, kind, y, size) {
    const p = sqPos(sq);
    const sp = badge(kind, DRAW[kind], size || 0.40);
    sp.position.set(p.x, TILE_TOP + y, p.z);
    markRoot.add(sp);
    return sp;
  }

  /* 성벽 */
  const wallRoot = new T.Group();
  scene.add(wallRoot);
  const walls = new Map();
  const brickMat = new T.MeshStandardMaterial({ color: 0x8C8496, roughness: 0.88, metalness: 0.05 });
  const brickMat2 = new T.MeshStandardMaterial({ color: 0x6E667C, roughness: 0.92, metalness: 0.04 });

  function makeWall(ttl) {
    const g = new T.Group();
    for (let row = 0; row < 4; row++) {
      const n = row % 2 ? 2 : 3;
      for (let i = 0; i < n; i++) {
        const b = new T.Mesh(new T.BoxGeometry(n === 3 ? 0.29 : 0.31, 0.135, 0.26), row % 2 === 0 ? brickMat : brickMat2);
        const x = n === 3 ? -0.30 + i * 0.30 : -0.155 + i * 0.31;
        b.position.set(x, 0.068 + row * 0.138, (i % 2 ? -0.03 : 0.03));
        b.rotation.y = (i % 2 ? 1 : -1) * 0.04;
        b.castShadow = true; b.receiveShadow = true;
        g.add(b);
      }
    }
    const bd = badge('ttl' + ttl, (c, N) => DRAW.ttl(c, N, ttl), 0.32);
    bd.position.set(0, 0.75, 0);
    g.add(bd);
    return g;
  }
  function syncWalls() {
    if (!S) return;
    for (const [sq, g] of Array.from(walls)) {
      if (!S.walls[sq]) { walls.delete(sq); wallRoot.remove(g); }
    }
    for (let i = 0; i < 64; i++) {
      const w = S.walls[i];
      if (!w) continue;
      let g = walls.get(i);
      if (!g) {
        g = makeWall(w.ttl);
        const p = sqPos(i);
        g.position.set(p.x, TILE_TOP, p.z);
        wallRoot.add(g);
        walls.set(i, g);
        tween(260, e => { g.scale.set(1, Math.max(0.05, e), 1); }, () => g.scale.set(1, 1, 1));
      } else if (g.userData.ttl !== w.ttl) {
        g.userData.ttl = w.ttl;
        walls.delete(i); wallRoot.remove(g);
        const ng = makeWall(w.ttl);
        const p = sqPos(i);
        ng.position.set(p.x, TILE_TOP, p.z);
        wallRoot.add(ng); walls.set(i, ng);
      }
    }
  }

  /* ── 보드 상태 표시 ───────────────────────────────────────────────────── */
  function syncMarks() {
    clearMarksGroup();
    if (!S) return;
    const chkW = inCheck(S, 'w'), chkB = inCheck(S, 'b');
    const kW = findKing(S, 'w'), kB = findKing(S, 'b');
    const atk = (ui && ui._atkSq) || {};
    const sel = ui ? ui.sel : null;
    const marks = (ui && ui.marks) || {};
    const danger = (ui && ui.danger) || new Set();

    const pieceTopAt = sq => {
      const p = S.b[sq];
      return p ? (PIECE_H[p.t] || 0.7) : 0;
    };

    if (S.lastMove) {
      for (const s of [S.lastMove.from, S.lastMove.to]) {
        if (s != null) glowAt(s, 0xFFD84D, 0.22, false);
      }
    }

    if (sel != null) {
      glowAt(sel, 0x35E0F5, 0.20, true);
      ringAt(sel, 0x7BF2FF);
    }

    for (let i = 0; i < 64; i++) {
      const p = S.b[i];
      const mk = marks[i];
      if (mk === 'mv') {
        dotAt(i, 0x86F5A8);
        ringAt(i, 0x4ADE80, null, true, 0.015);
      } else if (mk === 'cap') {
        ringAt(i, 0xFF5470);
      } else if (mk === 'ab') {
        dashedRingAt(i, 0x8B7CF6);
      } else if (mk === 'hook') {
        ringAt(i, 0x4BE0F5);
      }
      if (danger.has(i)) badgeAt(i, 'danger', pieceTopAt(i) + 0.42, 0.34);
      const a = atk[i];
      if (a) {
        ringAt(i, 0xFF8620, 'big', false, 0.015);
        badgeAt(i, 'aim', pieceTopAt(i) + 0.40, 0.34);
      }
      if (p && p.t === 'k' && ((p.c === 'w' && chkW && kW === i) || (p.c === 'b' && chkB && kB === i))) {
        glowAt(i, 0xFF2D55, 0.55, true);
        const rg = ringAt(i, 0xFF4466, 'big', false, 0.01);
        pulsers.push({ mat: rg.material, base: 0.95, sp: 4.2, ph: 0 });
      }
      if (ui && ui.kingThreat === i) badgeAt(i, 'beam', pieceTopAt(i) + 0.52, 0.42);
      if (ui && ui.kingJumpThreat === i) badgeAt(i, 'jump', pieceTopAt(i) + 0.52, 0.42);
    }

    /* 나이트 잠복: 보드 밖으로 사라진 자리에 어두운 표식 */
    for (const side of ['w', 'b']) {
      const h = S.hidden[side];
      if (h && h.from != null) {
        glowAt(h.from, 0x1A1030, 0.55, true);
        ringAt(h.from, 0x8B7CF6, null, true, 0.05);
      }
    }

    /* 선택 기물을 노리는 적 · 내 킹을 노리는 적은 이미 atk 로 표시된다 */
    if (ui && ui.sel !== null && ui.selAtk && ui.selAtk.length) {
      for (const a2 of ui.selAtk) {
        if (!atk[a2.sq]) { ringAt(a2.sq, 0xFF8620, 'big', false, 0.015); }
      }
    }
  }

  /* ── 이펙트 ───────────────────────────────────────────────────────────── */
  function flashAt(sq) {
    if (sq == null) return;
    const p = sqPos(sq);
    const m = new T.Mesh(MARK.discGeo, glowMat(0xFFF3C4, 0.85));
    m.rotation.x = -Math.PI / 2;
    m.position.set(p.x, TILE_TOP + 0.02, p.z);
    m.renderOrder = 4;
    scene.add(m);
    const ring = new T.Mesh(MARK.ringBig, ringMat(0xFFE9A8));
    ring.rotation.x = Math.PI / 2;
    ring.position.set(p.x, TILE_TOP + 0.03, p.z);
    ring.renderOrder = 4;
    scene.add(ring);
    tween(430, e => {
      m.material.opacity = 0.85 * (1 - e);
      m.scale.setScalar(0.4 + e * 1.4);
      ring.scale.setScalar(0.35 + e * 1.9);
      ring.material.opacity = 0.95 * (1 - e);
    }, () => { scene.remove(m); scene.remove(ring); m.material.dispose(); ring.material.dispose(); });
  }

  function beamFx(from, path) {
    if (!path || !path.length) return;
    const pts = [sqPos(from)].concat(path.map(sqPos));
    const grp = new T.Group();
    const geos = [];
    const haloM = new T.MeshBasicMaterial({ color: 0x36D8F0, transparent: true, opacity: 0.22, blending: T.AdditiveBlending, depthWrite: false, side: T.DoubleSide });
    const glowM = new T.MeshBasicMaterial({ color: 0x7CF3FF, transparent: true, opacity: 0.95, blending: T.AdditiveBlending, depthWrite: false });
    const coreM = new T.MeshBasicMaterial({ color: 0xFFFFFF, transparent: true, opacity: 0.95, blending: T.AdditiveBlending, depthWrite: false });
    const up = new T.Vector3(0, 1, 0);
    for (let i = 0; i < pts.length - 1; i++) {
      const a = new T.Vector3(pts[i].x, TILE_TOP + 0.42, pts[i].z);
      const b = new T.Vector3(pts[i + 1].x, TILE_TOP + 0.42, pts[i + 1].z);
      const dir = b.clone().sub(a);
      const len = dir.length();
      if (len < 0.001) continue;
      const g0 = new T.CylinderGeometry(0.19, 0.19, len, 10, 1, true);
      const g1 = new T.CylinderGeometry(0.075, 0.075, len, 10, 1, true);
      const g2 = new T.CylinderGeometry(0.024, 0.024, len, 8, 1, true);
      geos.push(g0, g1, g2);
      const m0 = new T.Mesh(g0, haloM);
      const m1 = new T.Mesh(g1, glowM);
      const m2 = new T.Mesh(g2, coreM);
      for (const m of [m0, m1, m2]) {
        m.position.copy(a).add(b).multiplyScalar(0.5);
        m.quaternion.setFromUnitVectors(up, dir.clone().normalize());
        grp.add(m);
      }
    }
    scene.add(grp);
    /* 광선 머리 */
    const head = new T.Mesh(new T.SphereGeometry(0.10, 14, 12), coreM);
    scene.add(head);
    const last = pts[pts.length - 1];
    tween(230, e => {
      const seg = e * (pts.length - 1);
      const i = Math.min(pts.length - 2, Math.floor(seg));
      const f = seg - i;
      head.position.set(
        pts[i].x + (pts[i + 1].x - pts[i].x) * f,
        TILE_TOP + 0.42,
        pts[i].z + (pts[i + 1].z - pts[i].z) * f
      );
    }, () => {
      head.position.set(last.x, TILE_TOP + 0.42, last.z);
      tween(520, e => {
        glowM.opacity = 0.95 * (1 - e);
        haloM.opacity = 0.22 * (1 - e);
        coreM.opacity = 0.95 * (1 - e);
        head.scale.setScalar(1 + e * 1.6);
      }, () => {
        scene.remove(grp); scene.remove(head);
        geos.forEach(g => g.dispose());
        glowM.dispose(); coreM.dispose(); haloM.dispose();
      });
    });
  }

  /* ── 카메라 ───────────────────────────────────────────────────────────── */
  // 고도 = 90° − phi. 기본 3D·흑 시점은 49°로 살짝 눕혀 기물 입체감을 살린다.
  const view = { theta: 0, phi: 0.715, zoom: 1 };
  const VIEWS = {
    '3d': { theta: 0, phi: 0.715, zoom: 1 },
    top: { theta: 0, phi: 0.10, zoom: 1 },
    flip: { theta: Math.PI, phi: 0.715, zoom: 1 },
  };

  // 캔버스 대비 보드 실루엣 채움 목표 (가로·세로)
  const FIT_X = 0.966, FIT_Y = 0.958;

  // 실제로 보이는 실루엣만 맞춘다 — 보드 상판 네 모서리·바닥 테두리·기물 최상단.
  // (이전에는 보드 위 허공(y=1.16)의 가상 점이 가로 폭을 잡아먹어 보드가 작게 보였다.)
  const fitPts = (() => {
    const pts = [];
    for (const x of [-HALF, 0, HALF]) for (const z of [-HALF, 0, HALF]) for (const y of [-0.46, TILE_TOP]) {
      pts.push(new T.Vector3(x, y, z));
    }
    for (const x of [-3.5, 3.5]) for (const z of [-3.5, 3.5]) pts.push(new T.Vector3(x, 1.62, z));
    return pts;
  })();
  const projM = new T.Matrix4();
  const tmpV = new T.Vector3();
  let camAspect = 1;
  let lift = 0;                       // 보드가 캔버스 세로 중앙에 오도록 카메라 리그를 내리는 값

  function placeCamera(R) {
    const sp = Math.sin(view.phi), cp = Math.cos(view.phi);
    const ty = target.y - lift;
    camera.position.set(R * sp * Math.sin(view.theta), ty + R * cp, R * sp * Math.cos(view.theta));
    camera.up.set(0, 1, 0);
    camera.lookAt(target.x, ty, target.z);
    camera.updateMatrixWorld(true);
  }
  function ndcBox(R) {
    placeCamera(R);
    projM.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const b = { x0: 1e9, x1: -1e9, y0: 1e9, y1: -1e9 };
    for (const p of fitPts) {
      tmpV.copy(p).applyMatrix4(projM);
      if (tmpV.x < b.x0) b.x0 = tmpV.x;
      if (tmpV.x > b.x1) b.x1 = tmpV.x;
      if (tmpV.y < b.y0) b.y0 = tmpV.y;
      if (tmpV.y > b.y1) b.y1 = tmpV.y;
    }
    return b;
  }
  function fitRadius() {
    let lo = 3, hi = 90;
    for (let i = 0; i < 22; i++) {
      const mid = (lo + hi) / 2, b = ndcBox(mid);
      const fx = ((b.x1 - b.x0) / 2) / FIT_X;
      const fy = ((b.y1 - b.y0) / 2) / FIT_Y;
      if (Math.max(fx, fy) > 1) lo = mid; else hi = mid;
    }
    return hi;
  }
  function applyCamera() {
    camera.aspect = camAspect;
    camera.updateProjectionMatrix();
    lift = 0;
    let R = fitRadius();
    // 세로 광학 중심 보정: 실루엣의 세로 무게중심을 캔버스 중앙에 둔다.
    const t = Math.tan(camera.fov * Math.PI / 360);
    const ce = Math.max(0.2, Math.cos(view.phi));
    for (let k = 0; k < 6; k++) {
      const b = ndcBox(R);
      const cy = (b.y0 + b.y1) / 2;
      if (Math.abs(cy) < 0.001) break;
      lift -= cy * R * t / ce;
      R = fitRadius();
    }
    placeCamera(R * view.zoom);
    camera.updateProjectionMatrix();
    dirty = true;
  }

  function setView(name, animate) {
    const v = VIEWS[name] || VIEWS['3d'];
    document.querySelectorAll('#viewBar .vb').forEach(b => b.classList.toggle('on', b.dataset.view === name));
    const t0 = { theta: view.theta, phi: view.phi, zoom: view.zoom };
    let d = v.theta - t0.theta;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    if (!animate || REDUCE) { view.theta = v.theta; view.phi = v.phi; view.zoom = v.zoom; applyCamera(); return; }
    tween(520, e => {
      view.theta = t0.theta + d * e;
      view.phi = t0.phi + (v.phi - t0.phi) * e;
      view.zoom = t0.zoom + (v.zoom - t0.zoom) * e;
      applyCamera();
    });
  }

  /* ── 크기 ─────────────────────────────────────────────────────────────── */
  function resize() {
    const w = boardEl.clientWidth || 360;
    const h = boardEl.clientHeight || 360;
    renderer.setSize(w, h, false);
    camAspect = w / h;
    camera.aspect = camAspect;
    camera.updateProjectionMatrix();
    applyCamera();
  }
  if (window.ResizeObserver) new ResizeObserver(resize).observe(boardEl);
  window.addEventListener('resize', resize);
  window.addEventListener('orientationchange', () => setTimeout(resize, 250));

  /* ── 입력: 탭 vs 드래그 회전 vs 핀치 확대 ─────────────────────────────── */
  const pointers = new Map();
  let gesture = null, pinch = null;
  const raycaster = new T.Raycaster();
  const ndc = new T.Vector2();

  function pickSquare(clientX, clientY) {
    const rect = boardEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return -1;
    ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    camera.updateMatrixWorld(true);
    raycaster.setFromCamera(ndc, camera);
    const objs = tiles.slice();
    for (const [, rec] of pieces) objs.push(rec.grp);
    for (const [, g] of walls) objs.push(g);
    const hits = raycaster.intersectObjects(objs, true);
    for (const h of hits) {
      let o = h.object;
      while (o) {
        if (o.userData && o.userData.sq != null) return o.userData.sq;
        if (o.userData && o.userData.pid != null) {
          const rec = pieces.get(o.userData.pid);
          if (rec) return rec.sq;
        }
        o = o.parent;
      }
    }
    /* 기물·칸에 닿지 않으면 바닥 평면으로 계산 */
    const dir = raycaster.ray.direction, org = raycaster.ray.origin;
    if (Math.abs(dir.y) < 1e-5) return -1;
    const t = (TILE_TOP - org.y) / dir.y;
    if (t <= 0) return -1;
    const px = org.x + dir.x * t, pz = org.z + dir.z * t;
    const c = Math.floor(px + 4), r = Math.floor(pz + 4);
    if (c < 0 || c > 7 || r < 0 || r > 7) return -1;
    return r * 8 + c;
  }

  function tapSquare(clientX, clientY) {
    const sq = pickSquare(clientX, clientY);
    if (sq >= 0 && typeof onCellTap === 'function') onCellTap(sq);
    return sq;
  }

  boardEl.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      gesture = { x: e.clientX, y: e.clientY, t: performance.now(), moved: 0, drag: false, theta: view.theta, phi: view.phi };
      try { boardEl.setPointerCapture(e.pointerId); } catch (_) {}
    } else if (pointers.size === 2) {
      gesture = null;
      const it = Array.from(pointers.values());
      pinch = { d: Math.hypot(it[0].x - it[1].x, it[0].y - it[1].y), zoom: view.zoom };
    }
  }, { passive: true });

  boardEl.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pointers.size >= 2) {
      const it = Array.from(pointers.values());
      const d = Math.hypot(it[0].x - it[1].x, it[0].y - it[1].y);
      if (d > 8 && pinch.d > 8) {
        view.zoom = clamp(pinch.zoom * pinch.d / d, 0.62, 2.0);
        applyCamera();
      }
      return;
    }
    if (!gesture) return;
    const dx = e.clientX - gesture.x, dy = e.clientY - gesture.y;
    const dist = Math.hypot(dx, dy);
    if (dist > gesture.moved) gesture.moved = dist;
    if (gesture.moved > 8) gesture.drag = true;
    if (gesture.drag) {
      view.theta = gesture.theta - dx * 0.0085;
      view.phi = clamp(gesture.phi - dy * 0.0060, 0.08, 1.32);
      applyCamera();
    }
  }, { passive: true });

  function endPointer(e, cancelled) {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (!gesture) { if (pointers.size === 0) gesture = null; return; }
    const dt = performance.now() - gesture.t;
    const moved = Math.max(gesture.moved, Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y));
    const wasDrag = gesture.drag;
    if (pointers.size === 0) gesture = null;
    if (cancelled || wasDrag || moved > 8 || dt > 700) return;
    tapSquare(e.clientX, e.clientY);
  }
  boardEl.addEventListener('pointerup', e => endPointer(e, false));
  boardEl.addEventListener('pointercancel', e => endPointer(e, true));

  boardEl.addEventListener('wheel', e => {
    e.preventDefault();
    view.zoom = clamp(view.zoom * Math.exp(e.deltaY * 0.0012), 0.62, 2.0);
    applyCamera();
  }, { passive: false });

  document.querySelectorAll('#viewBar .vb').forEach(b => {
    b.addEventListener('click', ev => { ev.stopPropagation(); setView(b.dataset.view, true); });
  });

  /* ── 루프 (필요할 때만 그린다: 모바일 발열·배터리 배려) ───────────────── */
  let active = true;
  let firstFrame = true;
  let dirty = true;
  let pulseClock = 0;

  function frame(now) {
    requestAnimationFrame(frame);
    if (!active) return;
    const animating = tweens.length > 0;
    const pulsing = pulsers.length > 0;
    let need = dirty || animating;
    if (pulsing && now - pulseClock > 60) { need = true; pulseClock = now; }
    if (!need) return;
    dirty = false;
    if (animating) {
      for (let i = tweens.length - 1; i >= 0; i--) {
        const tw = tweens[i];
        const k = clamp((now - tw.t0) / tw.dur, 0, 1);
        try { tw.onUpdate(easeInOut(k)); } catch (err) { console.error('[chess3d] tween', err); }
        if (k >= 1) {
          tweens.splice(i, 1);
          if (tw.onDone) { try { tw.onDone(); } catch (err) { console.error('[chess3d] tween done', err); } }
        }
      }
    }
    if (pulsing) {
      for (const p of pulsers) {
        p.mat.opacity = p.base * (0.55 + 0.45 * Math.sin(now * 0.004 + p.ph));
      }
    }
    renderer.render(scene, camera);
    if (firstFrame) {
      firstFrame = false;
      document.body.classList.add('has3d');
    }
  }

  canvas.addEventListener('webglcontextlost', e => {
    e.preventDefault();
    active = false;
    document.body.classList.remove('has3d');
    console.warn('[chess3d] WebGL 컨텍스트 손실 · 2D 보드로 동작');
  });
  canvas.addEventListener('webglcontextrestored', () => {
    active = true;
    document.body.classList.add('has3d');
    resize();
    rebuild();
    sync();
    dirty = true;
    console.log('[chess3d] WebGL 컨텍스트 복구 · 3D 보드 재개');
  });

  /* ── 동기화 진입점 ────────────────────────────────────────────────────── */
  function sync() {
    if (!active) return;
    try {
      syncPieces();
      syncWalls();
      syncMarks();
      dirty = true;
    } catch (err) {
      console.error('[chess3d] sync 실패', err);
    }
  }

  window.CHESS3D = {
    enabled: true,
    sync,
    rebuild,
    scene,
    camera,
    pieces,
    flash: flashAt,
    beam: beamFx,
    setView,
    view,
    resize,
    tapSquare,
    pick: (x, y) => pickSquare(x, y),
    get pieceCount() { return pieces.size; },
    get tweens() { return tweens.length; },
  };

  /* ── 부트 ─────────────────────────────────────────────────────────────── */
  resize();
  setView('3d', false);
  sync();
  requestAnimationFrame(frame);
  console.log('[chess3d] 3D 보드 준비 완료 · 기물 ' + pieces.size + '개');
})();
