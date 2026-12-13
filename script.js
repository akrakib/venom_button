/* ==========================================================================
   Symbiote Subscribe Button
   --------------------------------------------------------------------------
   1. CONFIG        tuning values
   2. LiquidLayer   WebGL2 renderer: signed-distance "metaballs" + wet shading
   3. Tendril       spring-physics chain that reaches and coils
   4. Droplets      small ballistic splashes
   5. App           input, simulation loop, scene assembly
   ========================================================================== */
(() => {
  'use strict';

  /* ---------- 1. CONFIG ---------- */
  const CONFIG = {
    reachRadius: 330,      // px from the button edge at which the symbiote notices you
    releaseMargin: 70,     // extra distance before it lets go (hysteresis)
    nodes: 30,             // points per tendril
    step: 1 / 120,         // fixed physics timestep (s)
    maxDpr: 1.75,          // render resolution cap
    cornerRadius: 24,
  };

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const WAVE = reducedMotion ? 0.25 : 1;

  /* ---------- Math helpers ---------- */
  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const rand = (a, b) => a + Math.random() * (b - a);
  // Cheap, smooth pseudo-noise in [-1, 1]
  const wobble = (t, seed) =>
    (Math.sin(t + seed) + Math.sin(t * 2.13 + seed * 1.7) * 0.5 + Math.sin(t * 0.47 + seed * 3.1) * 0.7) / 2.2;

  /* ---------- 2. LiquidLayer ----------
     Every shape is a tapered capsule. The screen is split into tiles; each tile
     only evaluates the capsules that touch it, which keeps the fill cost low.
     Capsules of one strand are hard-unioned; different strands are smooth-
     unioned, which produces the webbing and merging of a viscous liquid.     */
  const TILE = 32;
  const PER_TILE = 96;
  const MAX_SEGMENTS = 2048;
  const MAX_TILES = 2048;
  const PAD = 22; // room for blending and contact shadow

  const VERT = `#version 300 es
  layout(location=0) in vec3 aTile;           // x, y (css px), segment count
  uniform vec2 uView;
  out vec2 vPos;
  flat out int vRow;
  flat out int vCount;
  void main() {
    vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
    vPos = aTile.xy + corner * ${TILE}.0;
    vRow = gl_InstanceID;
    vCount = int(aTile.z);
    gl_Position = vec4(vPos / uView * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
  }`;

  const FRAG = `#version 300 es
  precision highp float;
  precision highp int;
  in vec2 vPos;
  flat in int vRow;
  flat in int vCount;
  uniform highp sampler2D uSegments;          // 2 texels per segment
  uniform highp sampler2D uList;              // per-tile segment indices
  uniform vec4 uBody;                         // centre.xy, half size.xy
  uniform float uHasBody, uRadius, uTime, uAgitation, uScale, uShadow;
  uniform vec3 uRipple;                       // origin.xy, age (s)
  out vec4 outColor;

  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x),
               mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
  }

  // Current shape: distance, outward gradient, local thickness
  float D = 1e5; vec2 G = vec2(0.0); float R = 1.0;

  void merge(float d, vec2 g, float r) {
    float k = clamp(min(r, R) * 1.5, 1.5, 13.0);
    float h = max(k - abs(D - d), 0.0) / k;
    float m = clamp(0.5 + 0.5 * (D - d) / k, 0.0, 1.0);
    D = min(D, d) - h * h * k * 0.25;
    G = mix(G, g, m);
    R = mix(R, r, m);
  }

  // Organic height detail used to disturb the surface normal
  float surface(vec2 p) {
    vec2 q = p * 0.028;
    q += vec2(noise(q * 1.3 + uTime * 0.13), noise(q * 1.3 - uTime * 0.11)) * 1.6;
    float veins = 1.0 - abs(noise(q * 1.7) * 2.0 - 1.0);
    return noise(q) * 0.65 + pow(veins, 3.0) * 0.55;
  }

  // Studio environment seen in the wet reflection (screen space, y points down)
  vec3 studio(vec3 r) {
    float up = -r.y;
    vec3 c = vec3(0.006, 0.007, 0.010);
    // large soft box, upper left
    c += vec3(0.80, 0.86, 0.96) * smoothstep(0.34, 0.62, up) * (1.0 - smoothstep(0.80, 0.98, up))
         * smoothstep(-0.85, -0.35, r.x) * (1.0 - smoothstep(0.15, 0.6, r.x));
    // narrow strip light, right
    c += vec3(0.55, 0.66, 0.90) * smoothstep(0.66, 0.78, r.x) * (1.0 - smoothstep(0.86, 0.97, r.x))
         * smoothstep(-0.7, 0.1, up);
    // faint bounce from below
    c += vec3(0.11, 0.12, 0.16) * smoothstep(0.55, 0.95, -up);
    return c;
  }

  void main() {
    vec2 p = vPos;
    bool onBody = false;

    if (uHasBody > 0.5) {
      vec2 rel = p - uBody.xy;
      vec2 q = abs(rel) - uBody.zw + uRadius;
      vec2 o = max(q, 0.0);
      float d = length(o) + min(max(q.x, q.y), 0.0) - uRadius;
      vec2 g = (q.x > 0.0 || q.y > 0.0) ? normalize(o + 1e-5) : (q.x > q.y ? vec2(1, 0) : vec2(0, 1));
      // interior gradient is softened so the bevel has no hard diagonal creases
      vec2 soft = pow(clamp(1.0 + (abs(rel) - uBody.zw) / 24.0, 0.0, 1.0), vec2(2.0));
      if (d < -3.0) g = soft / max(length(soft), 1.0);
      g *= sign(rel + 1e-4);
      // living, uneven rim
      d += (noise(p * 0.045 + vec2(uTime * 0.35, -uTime * 0.27)) - 0.5) * (1.3 + uAgitation * 2.6);
      D = d; G = g; R = 22.0;
      onBody = d < 0.0;
    }

    // Fold the capsules of this tile into the shape, strand by strand
    float sd = 1e5, sr = 1.0, strand = -1.0;
    vec2 sg = vec2(0.0);
    for (int i = 0; i < vCount; i++) {
      int id = int(texelFetch(uList, ivec2(i, vRow), 0).r);
      vec4 ab = texelFetch(uSegments, ivec2((id & 511) * 2, id >> 9), 0);
      vec4 info = texelFetch(uSegments, ivec2((id & 511) * 2 + 1, id >> 9), 0);
      if (info.z != strand) {
        if (strand >= 0.0) merge(sd, sg, sr);
        strand = info.z; sd = 1e5;
      }
      vec2 pa = p - ab.xy, ba = ab.zw - ab.xy;
      float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-4), 0.0, 1.0);
      vec2 v = pa - ba * h;
      float len = length(v), r = mix(info.x, info.y, h);
      if (len - r < sd) { sd = len - r; sg = v / max(len, 1e-4); sr = r; }
    }
    if (strand >= 0.0) merge(sd, sg, sr);

    float aa = 1.0 / uScale;
    float alpha = 1.0 - smoothstep(-aa, aa, D);
    float shadow = uShadow * exp(-max(D, 0.0) / 9.0) * (1.0 - smoothstep(12.0, ${PAD}.0, D));
    if (alpha <= 0.0 && shadow < 0.004) discard;

    vec3 col = vec3(0.0);
    if (alpha > 0.0) {
      // Rounded cross-section: the normal tips over toward the silhouette
      float q = clamp(1.0 + D / max(R, 1.0), 0.0, 0.985);
      vec2 g = G / max(length(G), 1.0);
      vec3 n = vec3(g * q, sqrt(max(1.0 - q * q, 0.0)));

      float s0 = surface(p);
      vec2 bump = vec2(surface(p + vec2(1.5, 0)) - s0, surface(p + vec2(0, 1.5)) - s0);
      float calm = 1.0;
      if (uHasBody > 0.5) {
        vec2 e = (p - uBody.xy) / uBody.zw;
        calm = mix(0.08, 0.5, smoothstep(0.55, 1.15, length(e * vec2(1.0, 0.8))));  // keep the label clean
        float age = uRipple.z;
        float dist = distance(p, uRipple.xy);
        float wave = sin((dist - age * 260.0) * 0.16) * exp(-age * 3.0) * exp(-pow((dist - age * 260.0) / 34.0, 2.0));
        bump += normalize(p - uRipple.xy + 0.001) * wave * 0.35;
      }
      n = normalize(vec3(n.xy - bump * 2.4 * calm, n.z + 0.001));

      vec3 refl = vec3(2.0 * n.z * n.xy, 2.0 * n.z * n.z - 1.0);
      float fres = 0.16 + 0.84 * pow(1.0 - n.z, 2.2);
      col = vec3(0.004, 0.0045, 0.006) + studio(refl) * (0.35 + fres);

      float broad = mix(0.4, 1.0, smoothstep(1.5, 5.0, R));      // no sparkle on hair-thin strands
      vec3 h1 = normalize(vec3(-0.45, -0.62, 1.25));
      vec3 h2 = normalize(vec3(0.62, -0.25, 0.9));
      col += vec3(1.0) * pow(max(dot(n, h1), 0.0), 110.0) * 0.85 * broad;
      col += vec3(0.62, 0.74, 1.0) * pow(max(dot(n, h2), 0.0), 60.0) * 0.35 * broad;
      col += vec3(0.10, 0.13, 0.19) * pow(1.0 - n.z, 3.0);                       // cool rim light

      if (uHasBody > 0.5 && onBody) {
        // curved gloss along the top lip, broken up so it looks wet
        vec2 e = (p - uBody.xy) / uBody.zw;
        float arc = e.y + 0.70 - e.x * e.x * 0.10 + (noise(p * 0.035 + uTime * 0.2) - 0.5) * 0.10;
        float gloss = exp(-arc * arc * 170.0) * smoothstep(1.0, 0.45, abs(e.x + 0.12));
        col += vec3(0.62, 0.69, 0.82) * gloss * 0.34;
      }
      col = col / (1.0 + col * 0.28);
      col += (hash(p + fract(uTime)) - 0.5) / 255.0;                             // dither
    }
    float a = alpha + shadow * (1.0 - alpha);
    outColor = vec4(col * alpha, a);                                             // premultiplied
  }`;

  class LiquidLayer {
    constructor(canvas) {
      this.canvas = canvas;
      const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false });
      if (!gl) throw new Error('WebGL2 unavailable');
      this.gl = gl;
      this.segments = new Float32Array(MAX_SEGMENTS * 8);
      this.tileData = new Float32Array(MAX_TILES * 3);
      this.list = new Float32Array(MAX_TILES * PER_TILE);
      this.count = 0;
      this.scale = 1;
      this.init();
      canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
      canvas.addEventListener('webglcontextrestored', () => this.init());
    }

    init() {
      const gl = this.gl;
      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
        return s;
      };
      const prog = gl.createProgram();
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
      gl.useProgram(prog);

      this.uniforms = {};
      ['uView', 'uSegments', 'uList', 'uBody', 'uHasBody', 'uRadius', 'uTime', 'uAgitation', 'uScale', 'uShadow', 'uRipple']
        .forEach((n) => { this.uniforms[n] = gl.getUniformLocation(prog, n); });

      this.buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(0, 1);

      const texture = (unit, internal, w, h, format) => {
        const t = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texStorage2D(gl.TEXTURE_2D, 1, internal, w, h);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        return { t, unit, w, format };
      };
      this.segTex = texture(0, gl.RGBA32F, 1024, MAX_SEGMENTS / 512, gl.RGBA);
      this.listTex = texture(1, gl.R32F, PER_TILE, MAX_TILES, gl.RED);
      gl.uniform1i(this.uniforms.uSegments, 0);
      gl.uniform1i(this.uniforms.uList, 1);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }

    resize(w, h, dpr) {
      this.w = w; this.h = h; this.scale = dpr;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.cols = Math.ceil(w / TILE);
      this.rows = Math.ceil(h / TILE);
      this.bins = Array.from({ length: this.cols * this.rows }, () => []);
    }

    begin() { this.count = 0; }

    /** Queue a tapered capsule. Segments of one strand must be added consecutively. */
    capsule(ax, ay, bx, by, ra, rb, strand) {
      if (this.count >= MAX_SEGMENTS) return;
      const o = this.count++ * 8, s = this.segments;
      s[o] = ax; s[o + 1] = ay; s[o + 2] = bx; s[o + 3] = by;
      s[o + 4] = ra; s[o + 5] = rb; s[o + 6] = strand; s[o + 7] = 0;
    }

    render(scene) {
      const gl = this.gl, { cols, rows, bins, segments: s } = this;
      for (const b of bins) b.length = 0;

      // Bin every segment into the tiles it can affect
      for (let i = 0; i < this.count; i++) {
        const o = i * 8;
        const ax = s[o], ay = s[o + 1], bx = s[o + 2], by = s[o + 3];
        const reach = Math.max(s[o + 4], s[o + 5]) + PAD;
        const x0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach) / TILE));
        const x1 = Math.min(cols - 1, Math.floor((Math.max(ax, bx) + reach) / TILE));
        const y0 = Math.max(0, Math.floor((Math.min(ay, by) - reach) / TILE));
        const y1 = Math.min(rows - 1, Math.floor((Math.max(ay, by) + reach) / TILE));
        const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy || 1;
        const limit = (reach + TILE * 0.71) ** 2;
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const cx = (x + 0.5) * TILE - ax, cy = (y + 0.5) * TILE - ay;
            const t = clamp((cx * dx + cy * dy) / len2, 0, 1);
            if ((cx - dx * t) ** 2 + (cy - dy * t) ** 2 > limit) continue;
            const bin = bins[y * cols + x];
            if (bin.length < PER_TILE) bin.push(i);
          }
        }
      }

      // Compact the occupied tiles
      const body = scene.body;
      let tiles = 0;
      for (let y = 0; y < rows && tiles < MAX_TILES; y++) {
        for (let x = 0; x < cols && tiles < MAX_TILES; x++) {
          const bin = bins[y * cols + x];
          const touchesBody = body &&
            (x + 1) * TILE > body.x - body.hw - PAD && x * TILE < body.x + body.hw + PAD &&
            (y + 1) * TILE > body.y - body.hh - PAD && y * TILE < body.y + body.hh + PAD;
          if (!bin.length && !touchesBody) continue;
          this.tileData[tiles * 3] = x * TILE;
          this.tileData[tiles * 3 + 1] = y * TILE;
          this.tileData[tiles * 3 + 2] = bin.length;
          this.list.set(bin, tiles * PER_TILE);
          tiles++;
        }
      }

      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (!tiles) return;

      const upload = (tex, height, data) => {
        gl.activeTexture(gl.TEXTURE0 + tex.unit);
        gl.bindTexture(gl.TEXTURE_2D, tex.t);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, tex.w, height, tex.format, gl.FLOAT, data);
      };
      upload(this.segTex, Math.max(1, Math.ceil(this.count / 512)), this.segments);
      upload(this.listTex, tiles, this.list);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, this.tileData.subarray(0, tiles * 3), gl.DYNAMIC_DRAW);

      const u = this.uniforms;
      gl.uniform2f(u.uView, this.w, this.h);
      gl.uniform1f(u.uScale, this.scale);
      gl.uniform1f(u.uTime, scene.time);
      gl.uniform1f(u.uAgitation, scene.agitation);
      gl.uniform1f(u.uShadow, scene.shadow);
      gl.uniform1f(u.uHasBody, body ? 1 : 0);
      if (body) {
        gl.uniform4f(u.uBody, body.x, body.y, body.hw, body.hh);
        gl.uniform1f(u.uRadius, CONFIG.cornerRadius);
        gl.uniform3f(u.uRipple, scene.ripple.x, scene.ripple.y, scene.ripple.age);
      }
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, tiles);
    }
  }

  /* ---------- Rounded-rect perimeter: u in [0,1) -> point + outward normal ---------- */
  function perimeter(body, u) {
    const r = CONFIG.cornerRadius;
    const w = (body.hw - r) * 2, h = (body.hh - r) * 2, arc = (Math.PI / 2) * r;
    let d = (((u % 1) + 1) % 1) * (2 * w + 2 * h + 4 * arc);
    const sides = [
      [w, -w / 2, -body.hh, 1, 0, -Math.PI / 2], [h, body.hw, -h / 2, 0, 1, 0],
      [w, w / 2, body.hh, -1, 0, Math.PI / 2],   [h, -body.hw, h / 2, 0, -1, Math.PI],
    ];
    const corners = [[w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2], [-w / 2, -h / 2]];
    for (let i = 0; i < 4; i++) {
      const [len, x, y, dx, dy, a] = sides[i];
      if (d <= len) return { x: body.x + x + dx * d, y: body.y + y + dy * d, nx: Math.cos(a), ny: Math.sin(a) };
      d -= len;
      if (d <= arc) {
        const c = a + d / r, [cx, cy] = corners[i];
        return { x: body.x + cx + Math.cos(c) * r, y: body.y + cy + Math.sin(c) * r, nx: Math.cos(c), ny: Math.sin(c) };
      }
      d -= arc;
    }
    return { x: body.x, y: body.y - body.hh, nx: 0, ny: -1 };
  }

  /* ---------- 3. Tendril ---------- */
  class Tendril {
    constructor(index, u) {
      const N = CONFIG.nodes;
      this.u = u;
      this.seed = rand(0, 100);
      this.thickness = [9.5, 6, 7.5, 4.2, 8.5, 5, 3.4][index % 7] * rand(0.9, 1.15);
      this.speed = rand(0.7, 1.25);
      this.coilRadius = 19 + (index % 5) * 4.5 + rand(-1.5, 1.5);  // nested, not stacked
      this.coilTurns = rand(0.65, 1.15);
      this.tilt = rand(-1.2, 1.2);
      this.flatten = rand(0.38, 0.72);
      this.spin = index % 2 ? 1 : -1;
      this.x = new Float32Array(N); this.y = new Float32Array(N);
      this.vx = new Float32Array(N); this.vy = new Float32Array(N);
      this.tx = new Float32Array(N); this.ty = new Float32Array(N);
      this.front = new Uint8Array(N);   // 1 = this node passes in front of the cursor
      this.coiled = new Uint8Array(N);
      this.radius = new Float32Array(N);
      this.reach = 0; this.reachV = 0; // extension along the path, 0..1
      this.wrap = 0;                   // how far the coil has closed, 0..1
      this.weight = 0;                 // how much this root wants the cursor
      this.grabber = false;            // only the closest few close a coil
      this.length = 0;
      this.touching = false;
      this.placed = false;
    }

    /** Build the target shape for this instant. */
    aim(app, dt) {
      const N = CONFIG.nodes, t = app.time;
      const root = perimeter(app.body, this.u + wobble(t * 0.25, this.seed) * 0.006);
      this.root = root;
      const goal = app.goal;

      // Under-damped on the way out (lunges), critically damped on the way back
      const wanted = app.engaged ? this.weight * (app.inside ? 0.55 : 1) : 0;
      const out = wanted > this.reach;
      const k = out ? 55 * this.speed : 38 * this.speed;
      const c = 2 * Math.sqrt(k) * (out ? 0.68 : 1.0);
      this.reachV += (k * (wanted - this.reach) - c * this.reachV) * dt;
      this.reach = clamp(this.reach + this.reachV * dt, 0, 1.06);

      const canWrap = app.engaged && !app.inside && this.grabber && this.reach > 0.72;
      this.wrap = clamp(this.wrap + (canWrap ? dt * 1.9 * this.speed : -dt * 3.5), 0, 1);

      // Approach: cubic Bezier from the root to the entry point of the coil
      const rc = this.coilRadius * app.coilScale * (app.inside ? 0.82 : 1) * (1 + wobble(t * 1.7, this.seed) * 0.09);
      const ang = Math.atan2(root.y - goal.y, root.x - goal.x) + this.spin * 0.5;
      const ct = Math.cos(this.tilt), st = Math.sin(this.tilt);
      // angle on the tilted ellipse that faces the root
      const start = Math.atan2(Math.sin(ang - this.tilt) / this.flatten, Math.cos(ang - this.tilt));
      const ellipse = (a, grow) => {
        const ex = Math.cos(a) * rc * grow, ey = Math.sin(a) * rc * this.flatten * grow;
        return [goal.x + ex * ct - ey * st, goal.y + ex * st + ey * ct];
      };
      const [ex, ey] = ellipse(start, 1.08);
      const dist = Math.hypot(ex - root.x, ey - root.y);
      const inward = (ex - root.x) * root.nx + (ey - root.y) * root.ny < 0;
      const h = Math.min(dist * (inward ? 0.3 : 0.45), 110);
      const [tx, ty] = ellipse(start + this.spin * 0.35, 1.08);
      const tl = Math.hypot(tx - ex, ty - ey) || 1;
      const sway = wobble(t * 0.9, this.seed * 2) * Math.min(dist * 0.22, 38) * WAVE;
      const p1x = root.x + root.nx * h - root.ny * sway;
      const p1y = root.y + root.ny * h + root.nx * sway;
      const p2x = ex - ((tx - ex) / tl) * h * 0.55, p2y = ey - ((ty - ey) / tl) * h * 0.55;

      const approach = Math.max(dist * 1.08, 1);
      const sweep = this.coilTurns * TAU * this.wrap;
      const coilLen = rc * sweep * 0.8;
      const total = (approach + coilLen) * this.reach;
      this.length = total;

      // Idle: short restless bud along the surface normal
      const bud = Math.max(0, wobble(t * 0.55 * this.speed, this.seed * 5) - 0.12) * 30;
      const engage = smooth(0, 0.3, this.reach);

      for (let i = 0; i < N; i++) {
        const s = i / (N - 1);
        const along = s * total;
        let px, py;
        this.front[i] = 0;
        this.coiled[i] = 0;
        if (along <= approach || coilLen < 1) {
          const q = Math.min(along / approach, 1), m = 1 - q;
          px = m * m * m * root.x + 3 * m * m * q * p1x + 3 * m * q * q * p2x + q * q * q * ex;
          py = m * m * m * root.y + 3 * m * m * q * p1y + 3 * m * q * q * p2y + q * q * q * ey;
          // travelling muscular wave, pinned at both ends
          const wave = Math.sin(q * 8.5 - t * 3.1 * this.speed + this.seed) * Math.sin(q * Math.PI) *
                       Math.min(dist * 0.06, 11) * WAVE;
          const dx = ex - root.x, dy = ey - root.y, l = Math.hypot(dx, dy) || 1;
          px -= (dy / l) * wave; py += (dx / l) * wave;
        } else {
          const q = (along - approach) / coilLen;
          const a = start + this.spin * q * sweep;
          [px, py] = ellipse(a, 1.08 - q * 0.3);
          this.front[i] = Math.sin(a) > 0 ? 1 : 0;
          this.coiled[i] = 1;
        }
        const curl = wobble(t * 1.6 + s * 3, this.seed) * 11 * s * WAVE;
        const ix = root.x + root.nx * (s * bud - 3) - root.ny * curl * s;
        const iy = root.y + root.ny * (s * bud - 3) + root.nx * curl * s;
        this.tx[i] = lerp(ix, px, engage);
        this.ty[i] = lerp(iy, py, engage);
      }
      if (!this.placed) { this.x.set(this.tx); this.y.set(this.ty); this.placed = true; }
    }

    /** Damped springs toward the target, plus neighbour tension. */
    integrate(dt) {
      const N = CONFIG.nodes, { x, y, vx, vy, tx, ty } = this;
      for (let i = 1; i < N; i++) {
        const s = i / (N - 1);
        // stiff near the root and in the coil, loose and heavy in mid-span
        const k = this.coiled[i] ? 1300 : lerp(900, 300, Math.sin(Math.min(s * 1.25, 1) * Math.PI * 0.8));
        const c = 2 * 0.62 * Math.sqrt(k);
        vx[i] += (k * (tx[i] - x[i]) - c * vx[i]) * dt;
        vy[i] += (k * (ty[i] - y[i]) - c * vy[i]) * dt;
        x[i] += vx[i] * dt;
        y[i] += vy[i] * dt;
      }
      x[0] = tx[0]; y[0] = ty[0];
      for (let i = 1; i < N - 1; i++) {
        const f = this.coiled[i] ? 0.02 : 0.09;
        x[i] += ((x[i - 1] + x[i + 1]) * 0.5 - x[i]) * f;
        y[i] += ((y[i - 1] + y[i + 1]) * 0.5 - y[i]) * f;
      }
    }

    /** Thickness profile: flared root, stretch thinning, beads, bulbous tip. */
    shape(time) {
      const N = CONFIG.nodes;
      const out = smooth(0, 0.35, this.reach);
      const stretch = clamp(Math.sqrt(190 / Math.max(this.length, 60)), 0.62, 1.25);
      const base = this.thickness * lerp(0.4, 1.08, out);
      for (let i = 0; i < N; i++) {
        const s = i / (N - 1);
        const taper = lerp(1, 0.2, Math.pow(s, 0.55));
        const bead = 1 + Math.sin(s * 17 - time * 4.2 + this.seed) * 0.17 * Math.sin(s * Math.PI);
        const flare = Math.exp(-s * 11) * lerp(0.05, 1.15, out);
        const tip = Math.exp(-(((s - 1) * 16) ** 2)) * 0.2;
        let r = base * (taper * bead * lerp(1, stretch, Math.sin(s * Math.PI)) + flare + tip);
        if (this.coiled[i]) r = clamp(r, 2.1, 3.0 + this.thickness * 0.2);
        this.radius[i] = r;
      }
    }

    draw(back, front, id) {
      const N = CONFIG.nodes, { x, y, radius: r } = this;
      for (let i = 0; i < N - 1; i++) back.capsule(x[i], y[i], x[i + 1], y[i + 1], r[i], r[i + 1], id);
      for (let i = 0; i < N - 1; i++) {
        if (this.front[i] && this.front[i + 1]) front.capsule(x[i], y[i], x[i + 1], y[i + 1], r[i], r[i + 1], id);
      }
    }
  }

  /* ---------- Hair-thin sinew strung between neighbouring tendrils ---------- */
  function drawSinew(layer, a, b, sa, sb, time, id) {
    const ia = Math.round(sa * (CONFIG.nodes - 1)), ib = Math.round(sb * (CONFIG.nodes - 1));
    const x0 = a.x[ia], y0 = a.y[ia], x1 = b.x[ib], y1 = b.y[ib];
    const d = Math.hypot(x1 - x0, y1 - y0);
    const vis = Math.min(a.reach, b.reach);
    if (vis < 0.35 || d > 120 || d < 6) return;       // snaps when over-stretched
    const thin = (1 - d / 120) * smooth(0.35, 0.8, vis);
    const sag = d * 0.18 + Math.sin(time * 2 + id) * 2;
    let px = x0, py = y0, pr = 2.8 * thin + 0.4;
    for (let i = 1; i <= 8; i++) {
      const t = i / 8, m = 1 - t;
      const qx = m * x0 + t * x1, qy = m * y0 + t * y1 + 4 * t * m * sag * 0.6;
      const qr = 0.45 + thin * (0.5 + 2.3 * (2 * t - 1) ** 4);   // necked in the middle
      layer.capsule(px, py, qx, qy, pr, qr, id);
      px = qx; py = qy; pr = qr;
    }
  }

  /* ---------- 4. Droplets ---------- */
  class Droplets {
    constructor(max = 36) { this.items = []; this.max = reducedMotion ? 0 : max; }

    spawn(x, y, vx, vy, r) {
      if (this.items.length >= this.max) return;
      this.items.push({ x, y, vx, vy, r, age: 0, life: rand(0.45, 0.9) });
    }

    splash(x, y, count, power) {
      for (let i = 0; i < count; i++) {
        const a = rand(0, TAU), v = rand(0.35, 1) * power;
        this.spawn(x + Math.cos(a) * 9, y + Math.sin(a) * 9, Math.cos(a) * v, Math.sin(a) * v - power * 0.3, rand(1.1, 2.9));
      }
    }

    update(dt) {
      for (const d of this.items) {
        d.age += dt;
        d.vy += 560 * dt;
        d.vx *= 1 - dt * 1.2;
        d.x += d.vx * dt;
        d.y += d.vy * dt;
      }
      this.items = this.items.filter((d) => d.age < d.life);
    }

    draw(layer, id) {
      this.items.forEach((d, i) => {
        const r = d.r * (1 - smooth(0.55, 1, d.age / d.life));
        // velocity stretch gives each drop a liquid teardrop shape
        layer.capsule(d.x, d.y, d.x - d.vx * 0.022, d.y - d.vy * 0.022, r, r * 0.3, id + i);
      });
    }
  }

  /* ---------- 5. App ---------- */
  class App {
    constructor() {
      this.button = document.getElementById('subscribe');
      this.label = this.button.querySelector('.subscribe__label');
      this.back = new LiquidLayer(document.getElementById('goo-back'));
      this.front = new LiquidLayer(document.getElementById('goo-front'));

      // Roots spread unevenly around the rim
      this.tendrils = Array.from({ length: 22 }, (_, i) => new Tendril(i, (i + rand(-0.3, 0.3)) / 22));
      this.droplets = new Droplets();

      this.pointer = { x: -9999, y: -9999, present: false, type: 'mouse' };
      this.goal = { x: 0, y: 0, vx: 0, vy: 0 };
      this.ripple = { x: 0, y: 0, age: 10 };
      this.engaged = false;
      this.inside = false;
      this.agitation = 0;
      this.coilScale = 1;
      this.time = 0;
      this.accumulator = 0;
      this.last = performance.now();
      this.frameCost = 16;
      this.quality = Math.min(window.devicePixelRatio || 1, CONFIG.maxDpr);

      this.createCursor();
      this.bind();
      this.resize();
      requestAnimationFrame((t) => this.frame(t));
    }

    /* SVG arrow drawn between the two liquid layers */
    createCursor() {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('class', 'cursor');
      svg.setAttribute('viewBox', '0 0 24 32');
      svg.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', 'M2 2v22.500l5.600-5.300 4 9.300 4.700-2-4-9h8z');
      path.setAttribute('fill', '#f4f6fb');
      path.setAttribute('stroke', '#0a0b0e');
      path.setAttribute('stroke-width', '1.6');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
      document.querySelector('.stage').appendChild(svg);
      this.cursor = svg;
    }

    bind() {
      const move = (e) => {
        clearTimeout(this.releaseTimer);
        Object.assign(this.pointer, { x: e.clientX, y: e.clientY, present: true, type: e.pointerType || 'mouse' });
        const mouse = this.pointer.type === 'mouse';
        document.body.classList.toggle('has-cursor', mouse);
        this.cursor.style.opacity = mouse ? '1' : '0';
        this.cursor.style.transform = `translate(${e.clientX - 2}px, ${e.clientY - 2}px)`;
      };
      const leave = () => { this.pointer.present = false; this.cursor.style.opacity = '0'; };
      const lift = (e) => {
        if (e.pointerType !== 'mouse') this.releaseTimer = setTimeout(leave, 900);
      };

      window.addEventListener('pointermove', move, { passive: true });
      window.addEventListener('pointerdown', (e) => {
        move(e);
        this.droplets.splash(e.clientX, e.clientY, 6, 130);
      });
      window.addEventListener('pointerup', lift);
      window.addEventListener('pointercancel', lift);
      document.documentElement.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') leave(); });
      window.addEventListener('blur', leave);
      window.addEventListener('resize', () => this.resize());

      this.button.addEventListener('click', (e) => {
        const pressed = this.button.getAttribute('aria-pressed') !== 'true';
        this.button.setAttribute('aria-pressed', String(pressed));
        this.label.textContent = pressed ? 'Subscribed' : 'Subscribe';
        const keyboard = e.detail === 0;
        this.ripple.x = keyboard ? this.body.x : e.clientX;
        this.ripple.y = keyboard ? this.body.y : e.clientY;
        this.ripple.age = 0;
        for (const t of this.tendrils) t.reachV += rand(0.5, 2);
        this.droplets.splash(this.ripple.x, this.ripple.y, 12, 230);
      });
    }

    resize() {
      const w = window.innerWidth, h = window.innerHeight;
      this.back.resize(w, h, this.quality);
      this.front.resize(w, h, this.quality);
      const r = this.button.getBoundingClientRect();
      this.body = { x: r.left + r.width / 2, y: r.top + r.height / 2, hw: r.width / 2, hh: r.height / 2 };
      this.maxReach = Math.min(CONFIG.reachRadius, Math.max(w, h) * 0.42);
    }

    /* Decide whether to engage, where the coils should be, and who reaches */
    think(dt) {
      const { pointer: p, body: b, goal } = this;
      const keyboard = this.button.matches(':focus-visible') && !p.present;
      let px = p.x, py = p.y;
      if (keyboard) {                      // keyboard focus gets a gentle greeting
        px = b.x + b.hw + 46 + Math.sin(this.time) * 10;
        py = b.y - 30 + Math.cos(this.time * 1.3) * 14;
      }
      const touch = p.type !== 'mouse';
      this.coilScale = touch ? 1.7 : 1;
      if (!touch && !keyboard) { px += 6; py += 10; } // centre of the arrow, not its tip

      const dx = Math.max(Math.abs(px - b.x) - b.hw, 0), dy = Math.max(Math.abs(py - b.y) - b.hh, 0);
      const gap = Math.hypot(dx, dy);
      const limit = this.maxReach + (this.engaged ? CONFIG.releaseMargin : 0);
      const engaged = (p.present || keyboard) && gap < limit;

      if (engaged && !this.engaged && this.agitation < 0.15) {
        Object.assign(goal, { x: px, y: py, vx: 0, vy: 0 });
      }
      if (!engaged && this.engaged) {      // the grip tears free
        this.droplets.splash(goal.x, goal.y, 8, 110);
      }
      this.engaged = engaged;
      this.inside = engaged && gap === 0;
      this.cursor.classList.toggle('cursor--top', this.inside);
      this.agitation += ((engaged ? 1 - (gap / limit) * 0.5 : 0) - this.agitation) * Math.min(1, dt * 4);

      // Spring-smoothed target gives the organism a slight reaction delay
      if (p.present || keyboard) {
        goal.vx += ((px - goal.x) * 420 - goal.vx * 34) * dt;
        goal.vy += ((py - goal.y) * 420 - goal.vy * 34) * dt;
        goal.x += goal.vx * dt;
        goal.y += goal.vy * dt;
      }

      // Roots nearest to the target, and facing it, commit hardest
      const roots = this.tendrils.map((t) => perimeter(b, t.u));
      const dists = roots.map((r) => {
        const vx = goal.x - r.x, vy = goal.y - r.y, d = Math.hypot(vx, vy) || 1;
        const away = Math.max(0, -(vx * r.nx + vy * r.ny) / d);
        return d + away * 150;
      });
      const ranked = dists.map((d, i) => [d, i]).sort((a, c) => a[0] - c[0]);
      ranked.forEach(([, i], rank) => {
        const w = rank < 7 ? 1 : rank < 10 ? 0.34 - (rank - 7) * 0.07 : 0;
        const t = this.tendrils[i];
        t.weight += (w - t.weight) * Math.min(1, dt * 7);
        t.grabber = rank < (t.grabber ? 6 : 5);
      });
    }

    update(dt) {
      this.time += dt;
      this.ripple.age += dt;
      this.think(dt);
      for (const t of this.tendrils) {
        t.aim(this, dt);
        t.integrate(dt);
        const touching = t.wrap > 0.15;
        if (touching && !t.touching && Math.random() < 0.6) {
          this.droplets.splash(this.goal.x, this.goal.y, 2, 90);
        }
        t.touching = touching;
        // occasional drip from a stretched strand
        if (t.reach > 0.6 && Math.random() < dt * 0.12) {
          const i = 8 + Math.floor(rand(0, 12));
          this.droplets.spawn(t.x[i], t.y[i], t.vx[i] * 0.15, 20, rand(1.4, 2.8));
        }
      }
      this.droplets.update(dt);
    }

    draw() {
      const { back, front, tendrils, time } = this;
      back.begin();
      front.begin();
      tendrils.forEach((t, i) => { t.shape(time); t.draw(back, front, i); });

      // sinew between tendrils that are neighbours around the rim
      for (let i = 0; i < tendrils.length; i++) {
        const a = tendrils[i], b = tendrils[(i + 1) % tendrils.length];
        drawSinew(back, a, b, 0.2, 0.3, time, 40 + i);
        if (i % 3 === 0) drawSinew(back, a, b, 0.52, 0.42, time, 70 + i);
      }
      this.droplets.draw(back, 100);

      const breathe = Math.sin(time * 1.5) * 1.1 * WAVE;
      const body = { ...this.body, hw: this.body.hw + breathe * 0.6, hh: this.body.hh + breathe };
      const scene = { time, agitation: this.agitation, ripple: this.ripple };
      back.render({ ...scene, body, shadow: 0.55 });
      front.render({ ...scene, body: null, shadow: 0.15 });
    }

    frame(now) {
      const elapsed = Math.min((now - this.last) / 1000, 0.05);
      this.last = now;
      this.accumulator += elapsed;
      while (this.accumulator >= CONFIG.step) {
        this.update(CONFIG.step);
        this.accumulator -= CONFIG.step;
      }
      this.draw();

      // Adaptive resolution: ease off if the device cannot hold the frame rate
      this.frameCost = lerp(this.frameCost, elapsed * 1000, 0.04);
      if (this.frameCost > 23 && this.quality > 1) {
        this.quality = Math.max(1, this.quality - 0.25);
        this.frameCost = 16;
        this.resize();
      }
      requestAnimationFrame((t) => this.frame(t));
    }
  }

  try {
    window.symbiote = new App();
  } catch (err) {
    console.warn('Symbiote effect disabled:', err.message);
    document.documentElement.classList.add('no-webgl');
    document.querySelectorAll('canvas').forEach((c) => c.remove());
  }
})();
