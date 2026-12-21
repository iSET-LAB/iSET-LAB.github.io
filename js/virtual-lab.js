'use strict';

const $ = selector => document.querySelector(selector);
const canvas = $('canvas');
const gl = canvas.getContext('webgl', { alpha: true, antialias: true });
const locations = Array.from($('#locations').children);
const rad = Math.PI / 180;
const clamp = (x, min, max) => Math.min(max, Math.max(min, x));
const assets = 'images/virtual-lab/';

// Registered station coordinates in metres, bearing of the panorama seam,
// initial view and points of interest in pixels on a 1100 × 550 sphere map.
const stations = [
  { xyz: [0, 0, -1.2], seam: -80.75, start: 199, narrow: 166, pitch: -8,
    spots: [[166, 313, 'husky'], [265, 282, 'drone']] },
  { xyz: [-2.017, 1.830, -1.2], seam: -202.95, start: 102, narrow: 50, pitch: -8,
    spots: [[29, 322, 'arms'], [728, 314, 'husky']] },
  { xyz: [.047, 5.235, -1.2], seam: -145.8, start: 599, narrow: 621, pitch: -4,
    spots: [[621, 287, 'desks']] }
];
const equipment = {
  husky: ['Clearpath Husky A300', 'The Husky carries a Universal Robots UR5e arm. The mobile base and arm let researchers study navigation and manipulation together.'],
  drone: ['Aerial mapping', 'The lab uses drones to collect aerial images for site surveys, construction monitoring and inspection.'],
  arms: ['Robotic arms', 'These tabletop arms let researchers test how a robot reaches, grasps and moves objects.'],
  desks: ['Research workstations', 'Researchers use the lab’s workstations for 3D modeling, simulation and machine learning.']
};

function program(vertex, fragment) {
  const result = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
    gl.attachShader(result, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(result);
  if (!gl.getProgramParameter(result, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(result));
  return result;
}

function buffer(data) {
  const result = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, result);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  return result;
}

function attribute(shader, name, size, type = gl.FLOAT, stride = 0, offset = 0) {
  const id = gl.getAttribLocation(shader, name);
  gl.enableVertexAttribArray(id);
  gl.vertexAttribPointer(id, size, type, type === gl.UNSIGNED_BYTE, stride, offset);
  return id;
}

async function texture(file) {
  const img = new Image();
  img.src = assets + file;
  await img.decode();
  let source = img;
  if (img.width > gl.getParameter(gl.MAX_TEXTURE_SIZE)) {
    source = document.createElement('canvas');
    source.width = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    source.height = source.width * img.height / img.width;
    source.getContext('2d').drawImage(img, 0, 0, source.width, source.height);
  }
  const id = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, id);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  for (const edge of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) {
    gl.texParameteri(gl.TEXTURE_2D, edge, gl.CLAMP_TO_EDGE);
  }
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, source);
  return id;
}

let panorama, points, floor, quad, room, photo;
let station = 0, model = false, request = 0, frame = 0;
let yaw, pitch, zoom, offsetX, offsetY;
const center = [-.105, 1.1, -.09];

function setup() {
  quad = buffer(new Float32Array([-1,-1, 1,-1, -1,1, 1,1]));
  panorama = program(`
    attribute vec2 corner;
    varying vec2 screen;
    void main() {
      screen = corner;
      gl_Position = vec4(corner, 0., 1.);
    }`, `
    precision highp float;
    uniform sampler2D photo;
    uniform mat3 basis;
    uniform vec2 halfSize;
    uniform float seam;
    varying vec2 screen;
    void main() {
      vec3 ray = normalize(basis * vec3(screen * halfSize, 1.));
      float u = fract((seam - atan(ray.y, ray.x)) / 6.2831853);
      float v = (1.5707963 - asin(clamp(ray.z, -1., 1.))) / 2.35619449;
      gl_FragColor = texture2D(photo, vec2(u, v));
    }`);
  const projection = `
    uniform mat3 basis;
    uniform vec2 scale, offset;
    vec4 project(vec3 xyz) {
      vec3 p = (xyz - vec3(-.105, 1.1, -.09)) * basis;
      return vec4(p.xy * scale + offset, p.z / 12., 1.);
    }`;
  floor = program(projection + `
    attribute vec2 corner;
    varying vec2 uv;
    void main() {
      uv = (vec2(corner.x, -corner.y) + 1.) * .5;
      gl_Position = project(vec3(corner * vec2(3.5, 6.30) + vec2(-.08,1.12), -1.25));
    }`, `
    precision mediump float;
    uniform sampler2D photo;
    varying vec2 uv;
    void main() {
      gl_FragColor = texture2D(photo, uv);
    }`);
  points = program(projection + `
    attribute vec3 position, color;
    uniform float size;
    varying vec3 tint;
    void main() {
      vec3 p = position * .001;
      vec3 view = basis[2];
      // Cut away only the two walls between the viewer and the lab.
      bool nearX = (p.x < -3.49 && view.x > 0.) || (p.x > 3.29 && view.x < 0.);
      bool nearY = (p.y < -4.78 && view.y > 0.) || (p.y > 7.28 && view.y < 0.);
      gl_Position = nearX || nearY ? vec4(2.,2.,2.,1.) : project(p);
      gl_PointSize = size;
      tint = color;
    }`, `
    precision mediump float;
    varying vec3 tint;
    void main() {
      if (distance(gl_PointCoord, vec2(.5)) > .5) discard;
      gl_FragColor = vec4(tint, 1.);
    }`);
}

async function loadRoom() {
  const [data, ground] = await Promise.all([
    fetch(assets + 'room.bin').then(r => {
      if (!r.ok) throw Error('Missing scan');
      return r.arrayBuffer();
    }),
    texture('floor.jpg')
  ]);
  // Each sample is XYZ (three little-endian int16 mm) and RGB (three bytes).
  // Split into separate buffers to keep 16-bit attributes aligned.
  const count = data.byteLength / 9;
  if (!Number.isInteger(count) || !count) throw Error('Invalid scan');
  const bytes = new DataView(data);
  const xyz = new Int16Array(count * 3);
  const rgb = new Uint8Array(count * 3);
  for (let i = 0; i < count; i++) {
    for (let j = 0; j < 3; j++) {
      xyz[3*i+j] = bytes.getInt16(9*i+2*j, true);
      rgb[3*i+j] = bytes.getUint8(9*i+6+j);
    }
  }
  return { count, ground, xyz: buffer(xyz), rgb: buffer(rgb) };
}

// The same camera basis places both the WebGL scene and accessible HTML markers.
function direction(angle, elevation) {
  const c = Math.cos(elevation);
  return [Math.cos(angle)*c, Math.sin(angle)*c, Math.sin(elevation)];
}
const dot = (a,b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];

function draw() {
  frame = 0;
  if (!photo && !room) return;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.round(w * ratio), height = Math.round(h * ratio);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  gl.viewport(0, 0, width, height);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

  const halfAngle = Math.min(36*rad, Math.atan(1.16*h/w)) / zoom;
  pitch = model ? clamp(pitch, -87*rad, -16*rad) : clamp(pitch, halfAngle-44*rad, 81*rad);
  const right = direction(yaw-Math.PI/2, 0);
  const up = direction(yaw, pitch+Math.PI/2);
  const forward = direction(yaw, pitch);
  const matrix = [...right, ...up, ...forward];
  const portrait = h > w * 1.25;
  const scale = Math.max(1, Math.min((w-32)/(portrait ? 11.9 : 14.9),
    (h - (h < 485 ? 94 : 172))/12.9)) * zoom;
  const cx = w/2 + offsetX;
  const cy = h/2 + offsetY - (model && h >= 485 ? 18 : 0);
  const focal = h/2 / Math.tan(halfAngle);
  function use(shader) {
    gl.useProgram(shader);
    gl.uniformMatrix3fv(gl.getUniformLocation(shader, 'basis'), false, matrix);
    if (model) {
      gl.uniform2f(gl.getUniformLocation(shader, 'scale'), 2*scale/w, 2*scale/h);
      gl.uniform2f(gl.getUniformLocation(shader, 'offset'), 2*cx/w-1, 1-2*cy/h);
    }
  }
  function background(shader, image) {
    gl.bindTexture(gl.TEXTURE_2D, image);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    const index = attribute(shader, 'corner', 2);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disableVertexAttribArray(index);
  }

  $('#base').toggleAttribute('hidden', !model);
  if (model) {
    const corners = [[-3.58,-5.18], [3.42,-5.18], [3.42,7.42], [-3.58,7.42]];
    const outline = corners.map(([x,y]) => {
      const p = [x-center[0], y-center[1], -1.25-center[2]];
      return [cx + scale*dot(p, right), cy - scale*dot(p, up)];
    });
    const depth = Math.max(3, .14*scale*Math.cos(pitch));
    $('#base polygon').setAttribute('points', outline.map(([x,y]) => [x,y+depth]).join(' '));
    $('#base polygon + polygon').setAttribute('points', outline.join(' '));
    gl.enable(gl.DEPTH_TEST);
    use(floor);
    background(floor, room.ground);
    use(points);
    gl.uniform1f(gl.getUniformLocation(points, 'size'), Math.max(2, .044*scale*ratio));
    gl.bindBuffer(gl.ARRAY_BUFFER, room.xyz);
    const positions = attribute(points, 'position', 3, gl.SHORT);
    gl.bindBuffer(gl.ARRAY_BUFFER, room.rgb);
    const colors = attribute(points, 'color', 3, gl.UNSIGNED_BYTE);
    gl.drawArrays(gl.POINTS, 0, room.count);
    gl.disableVertexAttribArray(positions);
    gl.disableVertexAttribArray(colors);
  } else {
    gl.disable(gl.DEPTH_TEST);
    use(panorama);
    gl.uniform2f(gl.getUniformLocation(panorama, 'halfSize'), w/2/focal, h/2/focal);
    gl.uniform1f(gl.getUniformLocation(panorama, 'seam'), stations[station].seam*rad);
    background(panorama, photo);
  }

  for (const mark of $('#markers').children) {
    const p = mark.vector;
    const distance = dot(p, forward);
    const factor = model ? scale : focal/distance;
    const x = cx + dot(p, right)*factor, y = cy - dot(p, up)*factor;
    mark.hidden = (!model && distance < .01) || x < 22 || y < 22 || x > w-22 || y > h-22;
    if (!mark.hidden) {
      mark.style.left = x+'px';
      mark.style.top = y+'px';
    }
  }
}

function update() {
  if (!frame) frame = requestAnimationFrame(draw);
}
function reset() {
  const s = stations[station];
  const portrait = canvas.clientHeight > canvas.clientWidth * 1.25;
  const start = portrait ? s.narrow : s.start;
  yaw = (model ? (portrait ? 113 : 151) : s.seam - start*360/1100) * rad;
  pitch = (model ? -53 : s.pitch) * rad;
  zoom = 1;
  offsetX = offsetY = 0;
  $('#info').hidden = true;
  update();
}
function marker(type, label, title, vector, click) {
  const el = document.createElement('button');
  el.className = type;
  el.dataset.label = label;
  el.setAttribute('aria-label', title);
  el.vector = vector;
  const hint = document.createElement('span');
  hint.textContent = title;
  el.append(hint);
  el.onclick = click;
  $('#markers').append(el);
}
function markers() {
  $('#markers').replaceChildren();
  const s = stations[station];
  stations.forEach((target, i) => {
    // The divider blocks a direct path between the two end stations.
    if (!model && Math.abs(station-i) !== 1) return;
    const origin = model ? center : [s.xyz[0], s.xyz[1], 0];
    const vector = target.xyz.map((v,k) => v - origin[k]);
    marker(model ? 'station' : 'step', i+1, locations[i].textContent, vector, () => openView(i));
  });
  if (!model) {
    for (const [u, v, key] of s.spots) {
      const [title, description] = equipment[key];
      const vector = direction(s.seam*rad - u*Math.PI/550, (275-v)*Math.PI/550);
      marker('spot', 'i', title, vector, () => {
        $('#info h2').textContent = title;
        $('#info p').textContent = description;
        $('#info').hidden = false;
        $('#close').focus({preventScroll: true});
      });
    }
  }
}

async function openView(index, dollhouse = false) {
  const id = ++request;
  const status = $('#status');
  status.hidden = false;
  status.textContent = dollhouse ? 'Loading 3D scan…' : 'Loading panorama…';
  try {
    if (dollhouse) {
      if (!room) room = await loadRoom();
    } else if (index !== station || !photo) {
      const next = await texture('view-' + (index+1) + '.jpg');
      if (id !== request) return gl.deleteTexture(next);
      if (photo) gl.deleteTexture(photo);
      photo = next;
    }
    if (id !== request) return;
    model = dollhouse;
    station = index;
    $('#tour').setAttribute('aria-pressed', !model);
    $('#model').setAttribute('aria-pressed', model);
    locations.forEach((el, i) => el.setAttribute('aria-pressed', !model && i === station));
    $('#tip').textContent = model ? 'Drag to rotate · Shift + drag to pan' : 'Drag to look around';
    markers();
    reset();
    status.hidden = true;
  } catch (error) {
    if (id !== request) return;
    console.error(error);
    status.textContent = 'Unable to load this view. Choose a location to try again.';
  }
}

function magnify(factor) {
  zoom = clamp(zoom*factor, model ? .65 : 1, model ? 4 : 2.8);
  update();
}
function move(dx, dy, pan) {
  if (model && pan) {
    offsetX = clamp(offsetX+dx, -canvas.clientWidth, canvas.clientWidth);
    offsetY = clamp(offsetY+dy, -canvas.clientHeight, canvas.clientHeight);
  } else {
    const speed = (model ? -.006 : .003) / zoom;
    yaw += dx*speed;
    pitch += dy*speed;
  }
  update();
}

function controls() {
  locations.forEach((el, i) => el.onclick = () => openView(i));
  $('#model').onclick = () => openView(station, true);
  $('#tour').onclick = () => openView(station);
  $('#plus').onclick = () => magnify(1.22);
  $('#minus').onclick = () => magnify(1/1.22);
  $('#reset').onclick = reset;
  $('#close').onclick = () => { $('#info').hidden = true; canvas.focus(); };
  $('#help').onclick = () => $('dialog').showModal();
  $('#fullscreen').hidden = !document.fullscreenEnabled;
  $('#fullscreen').onclick = async () => {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  };
  document.onfullscreenchange = () => {
    const btn = $('#fullscreen');
    btn.title = document.fullscreenElement ? 'Exit fullscreen' : 'Enter fullscreen';
    btn.setAttribute('aria-label', btn.title);
  };
  canvas.onwheel = event => {
    event.preventDefault();
    magnify(Math.exp(-event.deltaY*.0015));
  };
  const pointers = new Map();
  canvas.onpointerdown = e => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, e);
    $('#info').hidden = true;
  };
  canvas.onlostpointercapture = e => pointers.delete(e.pointerId);
  canvas.onpointermove = e => {
    const last = pointers.get(e.pointerId);
    if (!last) return;
    const dx = e.clientX-last.clientX, dy = e.clientY-last.clientY;
    if (pointers.size === 2) {
      const other = Array.from(pointers.values()).find(p => p !== last);
      const distance = p => Math.hypot(other.clientX-p.clientX, other.clientY-p.clientY);
      magnify(distance(e)/Math.max(1, distance(last)));
      if (model) move(dx/2, dy/2, true);
    } else {
      move(dx, dy, e.shiftKey);
    }
    pointers.set(e.pointerId, e);
  };
  window.addEventListener('keydown', e => {
    if (e.ctrlKey || e.altKey || e.metaKey || $('dialog').open) return;
    switch (e.key) {
      case 'ArrowLeft': move(32, 0, e.shiftKey); break;
      case 'ArrowRight': move(-32, 0, e.shiftKey); break;
      case 'ArrowUp': move(0, 32, e.shiftKey); break;
      case 'ArrowDown': move(0, -32, e.shiftKey); break;
      case '+': case '=': magnify(1.22); break;
      case '-': magnify(1/1.22); break;
      case 'r': case 'R': reset(); break;
      case 'Escape': $('#info').hidden = true; break;
      default: return;
    }
    e.preventDefault();
  });
  new ResizeObserver(update).observe(canvas);
}

try {
  if (!gl) throw Error('WebGL unavailable');
  setup();
  controls();
  openView(0, location.hash === '#dollhouse');
} catch (error) {
  console.error(error);
  $('#status').textContent = 'Please enable WebGL to explore the lab in 3D. Select a photo below for a flat panorama.';
  for (const el of document.querySelectorAll('nav,.tools,#tip,.actions')) el.hidden = true;
  locations.forEach((el, i) => el.onclick = () => location.href = assets + 'view-' + (i+1) + '.jpg');
}
