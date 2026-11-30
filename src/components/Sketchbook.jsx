/* eslint-disable react/no-unknown-property */
import { useState, useEffect, useMemo, useRef, useLayoutEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import * as THREE from 'three';
import { BASE } from '@/paths'
import './Sketchbook.css';

// --- Model loading: prefetch cache + sequential parse queue ---
// GLB files are prefetched while a spread is settled, so a page turn never
// pays the network cost. Parses run one at a time through a queue — three
// models mounting together would otherwise parse in a single burst and
// stutter the landing.
const modelFileCache = new Map();
const prefetchModelFile = (src) => {
  if (!modelFileCache.has(src)) {
    modelFileCache.set(src, fetch(src).then((r) => r.arrayBuffer()));
  }
  return modelFileCache.get(src);
};
let modelParseChain = Promise.resolve();
const queueModelParse = (task) => {
  const run = modelParseChain.then(task);
  modelParseChain = run.catch(() => {});
  return run;
};

/**
 * Sketchbook — two stacks of A4 pages with a gap between them, laying on
 * the cutting mat. Content is glued/drawn onto pages: images at slight
 * angles with black corner dots, architectural sketches, and text blocks.
 *
 * Scroll progress drives page turns with flat zones (page settled) and
 * turn zones (page flipping). The right page only updates after a turn
 * completes, not when it starts.
 *
 * On mobile, one page is shown at a time with tap to turn.
 *
 * Props:
 * - visible: boolean
 * - scrollProgress: number (0-1) — drives page turns on desktop
 * - onTurnForward: callback when user wants to turn forward (arrow click)
 * - onTurnBack: callback when user wants to turn back (arrow click)
 */

/**
 * @typedef {Object} SketchbookItem
 * @property {string} type - 'image' | 'sketch' | 'text'
 * @property {string} [img]
 * @property {string} [text]
 * @property {string} [title]
 * @property {number} [x] - x position as % of page width (0-100)
 * @property {number} [y] - y position as % of page height (0-100)
 * @property {number} [w] - width as % of page width (0-100)
 * @property {number} [rotation] - rotation in degrees
 * @property {boolean} [taped] - show black corner dots
 * @property {string} [flipImg] - backside image; the image flips on click (type: 'image')
 * @property {string} [flipVideo] - backside video, loops muted; alternative to flipImg (type: 'image')
 * @property {Object} [flipBox] - expanded geometry {x, y, w} while flipped (type: 'image')
 * @property {string} [flipText] - caption below the backside image (type: 'image')
 * @property {string} [flipTextMobile] - mobile variant of flipText (type: 'image')
 * @property {number} [h] - box height as % of page height (pixel-arrow; bottom-align box on text)
 * @property {number} [headSize] - pixel arrow head size in px (type: 'pixel-arrow')
 * @property {number} [opacity] - item opacity (0-1), any type
 * @property {string} [strip] - pre-composed scanned film strip image (type: 'filmstrip')
 * @property {number} [frames] - frame count in the strip image (type: 'filmstrip')
 * @property {Object} [mobile] - geometry overrides merged on phones only
 * (x, y, w, h; h: 0 removes a desktop bottom-align box)
 * @property {Object} [labels] - caption labels config (type: 'planToggle'):
 * {x, y, w, base, over} — base/over caption texts; clicking over shows the sheet
 * @property {Object} [overlay] - overlay sheet config (type: 'planToggle'):
 * {img, overlayImg, x, y, w, margin, overlay, overlaySet} — the sheet slides in
 * from the right; margin grows the paper beyond the drawing on all sides;
 * overlay/overlaySet/overlayImg configure its gallery click
 */

/**
 * @typedef {Object} SketchbookPage
 * @property {SketchbookItem[]} items
 * @property {Object} [meta] - corner text (year, place, title); work = shared number for multi-spread projects
 */

/**
 * @typedef {Object} SketchbookProps
 * @property {SketchbookPage[]} [pages]
 * @property {boolean} [visible]
 * @property {number} [scrollProgress]
 * @property {number} [bookZoom] - 0 to 1, scales book from zoomed-in on image to resting size
 * @property {number} [imgAspect] - natural aspect ratio of the zoom image (w/h)
 * @property {string} [introSlideY] - translateY for the whole container, e.g. '100%' to
 * slide the book in from below the viewport (desktop landing transition)
 * @property {(src: string) => void} [onVideoOpen]
 * @property {(set: string[], index: number) => void} [onImageOpen]
 * @property {(set?: 'thesis' | 'bachelor') => void} [onMoreOpen] - which sheet set the MORE overlay shows
 * @property {(page: number) => void} [onNavigatePage]
 * @property {'forward' | 'back' | null} [turnHint] - desktop scroll hint: highlights the page side being scrolled toward
 */

// Measured from the scanned paper textures (width / height)
const PAGE_ASPECT = 1510 / 2153; // average of left (1505) and right (1515) page textures

// Page heights the type sizes are anchored to — text scales uniformly with
// the page on every screen. Desktop rem sizes were tuned in a maximized
// browser on a 3440x1440 screen; the mobile fit values (fontSizeMobile)
// are calibrated on a 390x844 phone, nudged ~5% smaller for readability.
const REF_PAGE_H = 1040;
const REF_MOBILE_PAGE_H = 540;

// Interactive film strip — one long pre-composed strip image (film base,
// sprocket holes and gaps baked in) slides behind a window. Each step
// centers one frame; the neighbouring frames peek in at the edges. The
// strip never scrolls past its own ends. Clicking the left half pulls the
// previous frame, the right half the next.
function FilmStrip({ strip, frames = 7, style }) {
  const [idx, setIdx] = useState(0);
  // Natural aspect of the scan, measured on load — scans of the same strip
  // come at different crops and resolutions, so the slot geometry is derived
  // per image instead of hardcoded.
  const [aspect, setAspect] = useState(0);
  const pull = (dir) => setIdx((i) => Math.max(0, Math.min(frames - 1, i + dir)));
  // The window height is the invariant: every scan is scaled to the same
  // film height (a fraction of the window width — sized so the full-width
  // diagram film above plus the texts below fit the page). The slot
  // (frame + gap) then covers TARGET_H * aspect / frames window widths.
  const TARGET_H = 0.458;
  const SLOT = aspect ? (TARGET_H * aspect) / frames : 0.857;
  const IMG = SLOT * frames;
  // Left edge of the strip image in window widths, centered on frame idx,
  // clamped so the strip never leaves the window at the ends
  const left = Math.max(1 - IMG, Math.min(0, 0.5 - (idx + 0.5) * SLOT));
  return (
    <div className="sketch-item sketch-filmstrip-window" style={style}>
      <div className="sketch-filmstrip-track" style={{ width: `${IMG * 100}%`, transform: `translateX(${(left / IMG) * 100}%)` }}>
        <img
          key={strip}
          src={strip}
          alt=""
          className="sketch-filmstrip-strip"
          draggable={false}
          onLoad={(e) => setAspect(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight)}
        />
      </div>
      <div className={`sketch-filmstrip-pull sketch-filmstrip-pull-left${idx === 0 ? ' sketch-filmstrip-pull-end' : ''}`} onClick={() => pull(-1)} aria-hidden="true" />
      <div className={`sketch-filmstrip-pull sketch-filmstrip-pull-right${idx === frames - 1 ? ' sketch-filmstrip-pull-end' : ''}`} onClick={() => pull(1)} aria-hidden="true" />
    </div>
  );
}

// Side-scrolling gallery — one full image at a time, no film elements and
// no peeking neighbours: just the current picture with pull arrows. Each
// pull slides the track to the previous/next image — the same sliding
// motion as the filmstrip, without the film look. The track never runs
// past its own ends.
function Gallery({ images, aspect: aspectOverride, style }) {
  const [idx, setIdx] = useState(0);
  // Natural aspect of the first image, measured on load — the window keeps
  // a stable aspect while the images load. An explicit aspect override
  // crops the images instead (object-fit: cover).
  const [naturalAspect, setNaturalAspect] = useState(0);
  const aspect = aspectOverride || naturalAspect || '16 / 9';
  const pull = (dir) => setIdx((i) => Math.max(0, Math.min(images.length - 1, i + dir)));
  return (
    <div className="sketch-item sketch-gallery-window" style={{ ...style, aspectRatio: aspect }}>
      <div className="sketch-gallery-track" style={{ transform: `translateX(-${idx * 100}%)` }}>
        {images.map((src, i) => (
          <img
            key={src}
            src={src}
            alt=""
            className="sketch-gallery-img"
            draggable={false}
            onLoad={i === 0 ? (e) => setNaturalAspect(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight) : undefined}
          />
        ))}
      </div>
      <div className={`sketch-gallery-pull sketch-gallery-pull-left${idx === 0 ? ' sketch-gallery-pull-end' : ''}`} onClick={() => pull(-1)} aria-hidden="true" />
      <div className={`sketch-gallery-pull sketch-gallery-pull-right${idx === images.length - 1 ? ' sketch-gallery-pull-end' : ''}`} onClick={() => pull(1)} aria-hidden="true" />
    </div>
  );
}

// Inline **bold** segments render heavier (e.g. an all-caps title inside
// a flowing paragraph)
const renderInlineBold = (text) => {
  const parts = text.split(/(\*\*[^*]+\*\*)/);
  return parts.map((p, i) =>
    p.startsWith('**') && p.endsWith('**') && p.length > 4
      ? <strong key={i} style={{ fontWeight: 700 }}>{p.slice(2, -2)}</strong>
      : p
  );
};

// Flip card — the image turns around its vertical axis on click to reveal a
// second image (or a looping video) on its back. The box keeps the front
// image's size; with flipBox it expands to the given page geometry while
// flipped. The back is a column with the back media at the top and an
// optional caption in the space below it.
function FlipCard({ front, back, backVideo, backText, flipBox, w, taped, holeColor, style }) {
  const [flipped, setFlipped] = useState(false);
  const [frontA, setFrontA] = useState(0);
  const [backA, setBackA] = useState(0);
  const expanded = flipped && flipBox;
  const boxStyle = { ...style };
  if (expanded) {
    boxStyle.left = `${flipBox.x}%`;
    boxStyle.top = `${flipBox.y}%`;
    boxStyle.width = `${flipBox.w}%`;
  }
  // Explicit box height from the visible face's aspect once measured — both
  // states need lengths so the expand/collapse transition animates. The
  // expanded height adds the back media's 6cqw top offset (in page-%).
  const activeW = expanded ? flipBox.w : w;
  const activeA = expanded ? backA : frontA;
  if (activeA) {
    const margin = expanded ? 0.06 * activeW * PAGE_ASPECT : 0;
    boxStyle.height = `${(activeW * PAGE_ASPECT) / activeA + margin}%`;
  }
  return (
    <div
      className={`sketch-item sketch-item-clickable sketch-flip${flipped ? ' sketch-flip-flipped' : ''}${expanded ? ' sketch-flip-expanded' : ''}`}
      style={boxStyle}
      role="button"
      tabIndex={0}
      aria-label={flipped ? 'Show the comic' : 'Show the technical image'}
      onClick={() => setFlipped((f) => !f)}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setFlipped((f) => !f); } }}
    >
      {taped && (
        <>
          <div className="sketch-hole sketch-hole-tl" style={{ backgroundColor: holeColor }} />
          <div className="sketch-hole sketch-hole-tr" style={{ backgroundColor: holeColor }} />
          <div className="sketch-hole sketch-hole-bl" style={{ backgroundColor: holeColor }} />
          <div className="sketch-hole sketch-hole-br" style={{ backgroundColor: holeColor }} />
        </>
      )}
      <div className="sketch-flip-inner">
        <img
          key={front}
          src={front}
          alt=""
          className="sketch-flip-face"
          draggable={false}
          onLoad={(e) => setFrontA(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight)}
        />
        <div className="sketch-flip-back">
          {backVideo ? (
            <video
              src={backVideo}
              autoPlay
              loop
              muted
              playsInline
              onLoadedMetadata={(e) => setBackA(e.currentTarget.videoWidth / e.currentTarget.videoHeight)}
            />
          ) : (
            <img
              key={back}
              src={back}
              alt=""
              draggable={false}
              onLoad={(e) => setBackA(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight)}
            />
          )}
          {backText && <div className="sketch-flip-back-text">{backText}</div>}
        </div>
      </div>
    </div>
  );
}

// 3D model — a GLB sitting on the page, seen from above. Press and hold
// to lift it: while held it rises off the page, grows and dragging turns
// it; letting go settles it back into its resting pose. The page's light
// comes from the left, so the key light does too and the cast shadow
// falls to the right of the model. The GLB loads with a plain GLTFLoader
// outside the render tree (no suspense), so load states are explicit:
// nothing while loading, a small note when the file is broken.
const MODEL_BASE_ROTATION = { x: 0.12, y: (170 * Math.PI) / 180 };
const MODEL_CAMERA = [0, 4.6, 1.1];
// While held, the item box grows by this factor (CSS scale) and the camera
// pulls back by the same factor — the model keeps its size but gains frame
// room, so lifting and turning never clip at the box edge
const MODEL_HELD_GROW = 1.5;
const MODEL_LIFT_SCALE = 1.25;
function StudioEnv() {
  const gl = useThree((state) => state.gl);
  const scene = useThree((state) => state.scene);
  const invalidate = useThree((state) => state.invalidate);
  useEffect(() => {
    // Dim image-based ambient — fills the shadow side without blowing out
    const pmrem = new THREE.PMREMGenerator(gl);
    const env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = env;
    scene.environmentIntensity = 0.1;
    pmrem.dispose();
    invalidate();
    return () => {
      scene.environment = null;
      scene.environmentIntensity = 1;
      env.dispose();
    };
  }, [gl, scene, invalidate]);
  return null;
}

// Places a clone of the loaded scene — an Object3D can only live in one
// scene graph — centered and fitted into a 2-unit box. The exported black
// metal is overridden with a light, rough concrete look; the concrete
// photo maps over the surface when provided. The spin group carries the
// fit + rotation; the lift group inside scales and rises, so the model
// grows off the page without sinking through its shadow. The camera
// tracks the lift so the bigger model stays in frame.
function FittedModel({ fitted, template, concreteMap, heldRef, rotRef, tile }) {
  const spin = useRef();
  const lift = useRef();
  const invalidate = useThree((state) => state.invalidate);
  const camera = useThree((state) => state.camera);
  const object = useMemo(() => {
    const clone = template.clone(true);
    // Light concrete instead of the exported black metal — the concrete
    // photo maps over the surface when provided, else a plain light grey
    clone.traverse((o) => {
      if (!o.isMesh) return;
      o.castShadow = true;
      o.receiveShadow = true;
      // The exported meshes have no UVs — generate box-projected
      // coordinates so the concrete photo can map over the surface
      const pos = o.geometry.attributes.position;
      if (pos && !o.geometry.attributes.uv) {
        const nor = o.geometry.attributes.normal;
        const g = o.geometry.clone();
        const uv = new Float32Array(pos.count * 2);
        for (let i = 0; i < pos.count; i++) {
          const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
          const nx = Math.abs(nor ? nor.getX(i) : 0);
          const ny = Math.abs(nor ? nor.getY(i) : 0);
          const nz = Math.abs(nor ? nor.getZ(i) : 0);
          let u, v;
          if (ny >= nx && ny >= nz) { u = x; v = z; }
          else if (nx >= nz) { u = z; v = y; }
          else { u = x; v = y; }
          uv[i * 2] = u * tile + 0.5;
          uv[i * 2 + 1] = v * tile + 0.5;
        }
        g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
        o.geometry = g;
      }
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      const overridden = mats.map((m) => {
        const c = m.clone();
        c.metalness = 0;
        c.roughness = 0.95;
        if (concreteMap) {
          c.map = concreteMap;
          c.color.set('#e8e8e8');
        } else {
          c.color.set('#bfbfbf');
        }
        if ('transmission' in c) c.transmission = 0;
        if ('clearcoat' in c) c.clearcoat = 0;
        c.needsUpdate = true;
        return c;
      });
      o.material = Array.isArray(o.material) ? overridden : overridden[0];
    });
    return clone;
  }, [template, concreteMap, tile]);
  useEffect(() => { invalidate(); }, [object, invalidate]);
  useFrame(() => {
    const l = lift.current;
    const g = spin.current;
    if (!l || !g) return;
    // Ease the lift toward held/resting: scale up and rise off the page
    const target = heldRef.current ? MODEL_LIFT_SCALE : 1;
    const cur = l.userData.s == null ? 1 : l.userData.s;
    const next = cur + (target - cur) * 0.16;
    l.userData.s = next;
    l.scale.setScalar(next);
    // Rise just enough that the growing model never sinks through its
    // shadow plane — the base stays glued to the page
    l.position.y = (next - 1) * -fitted.bottomY;
    // Camera tracks the box growth so the model keeps its on-page size
    const t = Math.max(0, Math.min(1, (next - 1) / (MODEL_LIFT_SCALE - 1)));
    const grow = 1 + (MODEL_HELD_GROW - 1) * t;
    camera.position.set(MODEL_CAMERA[0] * grow, MODEL_CAMERA[1] * grow, MODEL_CAMERA[2] * grow);
    camera.lookAt(0, 0, 0);
    // Ease toward the drag rotation (back to base when released)
    g.rotation.x += (rotRef.current.x - g.rotation.x) * 0.22;
    g.rotation.y += (rotRef.current.y - g.rotation.y) * 0.22;
    const settled = Math.abs(next - target) < 0.002
      && Math.abs(rotRef.current.x - g.rotation.x) < 0.002
      && Math.abs(rotRef.current.y - g.rotation.y) < 0.002;
    if (!settled) invalidate();
  });
  return (
    <group ref={spin} scale={fitted.scale} rotation={[MODEL_BASE_ROTATION.x, MODEL_BASE_ROTATION.y, 0]}>
      <group ref={lift}>
        <group position={fitted.offset}>
          <primitive object={object} />
        </group>
      </group>
    </group>
  );
}

// PlanToggle — caption labels (e.g. EG / OG) switching a transparent overlay
// plan on top of the base plan below it. The overlay sheet slides in from
// beyond the right page edge like tracing paper being laid over the
// drawing, and slides back out when the base caption is clicked again.
function PlanToggle({ labels, overlay, onImageOpen, isMobile }) {
  const [showOverlay, setShowOverlay] = useState(false);
  const overlayActive = overlay.overlay && !(isMobile && overlay.noMobileOverlay);
  // Paper border around the drawing, in % of page width — the sheet grows by
  // it on all sides while the drawing keeps its exact position and size
  const m = overlay.margin || 0;
  const paperW = overlay.w + 2 * m;
  return (
    <div
      className="sketch-item sketch-plan-toggle"
      style={{ position: 'absolute', inset: 0, overflow: 'hidden', pointerEvents: 'none', zIndex: 101 }}
    >
      {/* Caption labels — the switch */}
      <div
        className="sketch-plan-toggle-labels"
        style={{ position: 'absolute', left: `${labels.x}%`, top: `${labels.y}%`, width: `${labels.w}%`, pointerEvents: 'auto' }}
      >
        <span
          className={`sketch-plan-toggle-label${showOverlay ? '' : ' is-active'}`}
          onClick={() => setShowOverlay(false)}
        >
          {labels.base}
        </span>
        <span
          className={`sketch-plan-toggle-label${showOverlay ? ' is-active' : ''}`}
          onClick={() => setShowOverlay(true)}
        >
          {labels.over}
        </span>
      </div>
      {/* The overlay sheet — slides in from beyond the right page edge */}
      <AnimatePresence>
        {showOverlay && (
          <motion.div
            key="plan-overlay-sheet"
            className="sketch-plan-toggle-sheet"
            style={{
              position: 'absolute',
              left: `${overlay.x - m}%`,
              top: `${overlay.y - m * (210 / 297)}%`,
              width: `${paperW}%`,
              pointerEvents: 'auto',
              // Tracing paper look — matched to the page paper tone
              // (the scanned textures average rgb(204,204,204)), just a
              // touch milkier; frosted, with a soft shadow lifting it off
              backgroundColor: 'rgba(212, 212, 210, 0.65)',
              backdropFilter: 'blur(1.5px)',
              WebkitBackdropFilter: 'blur(1.5px)',
              boxShadow: '0 3px 14px rgba(0, 0, 0, 0.18)',
            }}
            initial={{ x: '175%', rotate: 2.5 }}
            animate={{ x: '0%', rotate: 0 }}
            exit={{ x: '175%', rotate: 2.5 }}
            transition={{ type: 'spring', stiffness: 120, damping: 19 }}
          >
            {/* The drawing sits inside the paper border, unchanged in size */}
            <div style={{ margin: `${(m / paperW) * 100}%` }}>
              <img
                src={overlay.img}
                alt=""
                className="sketch-image"
                onClick={overlayActive ? () => {
                  const set = overlay.overlaySet || [overlay.img];
                  const key = overlay.overlayImg || overlay.img;
                  onImageOpen?.(set, Math.max(0, set.indexOf(key)));
                } : undefined}
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function ModelItem({ src, texture, tile, poster, frameVisible, frameInset, style }) {
  const [template, setTemplate] = useState(null);
  const [concreteMap, setConcreteMap] = useState(null);
  const [failed, setFailed] = useState(false);
  const [held, setHeld] = useState(false);
  const [posterGone, setPosterGone] = useState(false);
  const heldRef = useRef(false);
  const rotRef = useRef({ ...MODEL_BASE_ROTATION });
  const dragRef = useRef(null);
  const invalidateRef = useRef(null);

  // Deferred + queued load: the page mounts at the START of a turn, so
  // waiting keeps the fetch/parse/WebGL setup off the turn animation. The
  // file usually comes from the prefetch cache (paid during idle).
  useEffect(() => {
    let alive = true;
    const timer = setTimeout(() => {
      queueModelParse(async () => {
        try {
          const buffer = await prefetchModelFile(src);
          if (!alive) return;
          new GLTFLoader().parse(
            buffer,
            src.substring(0, src.lastIndexOf('/') + 1),
            (gltf) => { if (alive) setTemplate(gltf.scene); },
            () => { if (alive) setFailed(true); }
          );
        } catch {
          if (alive) setFailed(true);
        }
      });
    }, 650);
    return () => { alive = false; clearTimeout(timer); };
  }, [src]);

  // Once the live model is in, the poster has served its purpose —
  // remove it shortly after the canvas fade completes
  useEffect(() => {
    if (!template) return;
    const t = setTimeout(() => setPosterGone(true), 600);
    return () => clearTimeout(t);
  }, [template]);

  // Optional concrete photo mapped over the model surface
  useEffect(() => {
    if (!texture) return;
    let alive = true;
    new THREE.TextureLoader().load(texture, (t) => {
      if (!alive) return;
      t.colorSpace = THREE.SRGBColorSpace;
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.repeat.set(2, 2);
      setConcreteMap(t);
    });
    return () => { alive = false; };
  }, [texture]);

  // Center the model and fit it into a 2-unit box once per load
  const fitted = useMemo(() => {
    if (!template) return null;
    const box = new THREE.Box3().setFromObject(template);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z) || 1;
    return {
      scale: 2 / maxDim,
      offset: center.clone().multiplyScalar(-1),
      bottomY: -size.y / 2,
    };
  }, [template]);

  // Hold to lift, drag to turn, release to settle back
  const onPointerDown = (e) => {
    heldRef.current = true;
    setHeld(true);
    dragRef.current = { x: e.clientX, y: e.clientY };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* older browsers */ }
    invalidateRef.current?.();
  };
  const onPointerMove = (e) => {
    const d = dragRef.current;
    if (!d || !heldRef.current) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    d.x = e.clientX;
    d.y = e.clientY;
    rotRef.current.y += dx * 0.011;
    rotRef.current.x = Math.max(-1.2, Math.min(1.2, rotRef.current.x + dy * 0.008));
    invalidateRef.current?.();
  };
  const release = () => {
    if (!heldRef.current && !dragRef.current) return;
    heldRef.current = false;
    setHeld(false);
    dragRef.current = null;
    rotRef.current = { ...MODEL_BASE_ROTATION };
    invalidateRef.current?.();
  };

  if (failed) {
    return (
      <div className="sketch-item sketch-model" style={style}>
        <div className="sketch-model-failed">3D MODEL FAILED TO LOAD</div>
      </div>
    );
  }

  // The box grows around its center while held; the camera pulls back in
  // sync, so the model itself stays the same size on the page
  const itemStyle = held
    ? { ...style, transform: `${style.transform || ''} scale(${MODEL_HELD_GROW})` }
    : style;

  return (
    <div
      className={'sketch-item sketch-item-clickable sketch-model' + (held ? ' sketch-model-held' : '')}
      style={itemStyle}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={release}
      onPointerCancel={release}
      onLostPointerCapture={release}
    >
      {/* Frame — revealed while the model hint text is hovered; set in
          40% from the box edges so it hugs the model */}
      <div
        className="sketch-model-frame"
        style={{ position: 'absolute', inset: frameInset || 0, border: '1px solid #cfcfcf', opacity: frameVisible ? 1 : 0, transition: 'opacity 0.2s ease' }}
      />
      {/* Poster — a lightweight, slightly darkened render of the model that
          shows instantly; the live canvas fades in over it when ready */}
      {poster && !posterGone && (
        <img
          src={poster}
          alt=""
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
        />
      )}
      {template && fitted && (
      <Canvas
        className="sketch-model-canvas"
        camera={{ position: MODEL_CAMERA, fov: 32 }}
        frameloop="demand"
        dpr={1}
        shadows
        gl={{ antialias: true, alpha: true, powerPreference: 'low-power' }}
        onCreated={({ invalidate, gl }) => { invalidateRef.current = invalidate; gl.toneMappingExposure = 1.05 }}
      >
        <ambientLight intensity={0.18} />
        {/* Key light from the left — the page's light direction; the cast
            shadow falls to the right, like the other objects on the page */}
        <directionalLight
          castShadow
          position={[-4, 6, 2]}
          intensity={2.75}
          shadow-mapSize-width={1024}
          shadow-mapSize-height={1024}
          shadow-camera-left={-2.5}
          shadow-camera-right={2.5}
          shadow-camera-top={2.5}
          shadow-camera-bottom={-2.5}
          shadow-camera-near={0.5}
          shadow-camera-far={20}
          shadow-bias={-0.0005}
        />
        {/* Soft fill from the right so the shadow side keeps some detail */}
        <directionalLight position={[3, 2, -2]} intensity={0.1} />
        <StudioEnv />
        {/* The page surface — invisible except where it catches the shadow */}
        <mesh
          receiveShadow
          rotation={[-Math.PI / 2, 0, 0]}
          position={[0, fitted.bottomY * fitted.scale - 0.002, 0]}
        >
          <planeGeometry args={[10, 10]} />
          <shadowMaterial opacity={0.6} />
        </mesh>
        <FittedModel fitted={fitted} template={template} concreteMap={concreteMap} heldRef={heldRef} rotRef={rotRef} tile={tile} />
      </Canvas>
      )}
    </div>
  );
}

/** @param {SketchbookProps} props */
export default function Sketchbook({
  pages = [],
  visible = false,
  scrollProgress = 0,
  bookZoom = 1,
  imgAspect = 0,
  introSlideY = '0%',
  onVideoOpen,
  onImageOpen,
  onMoreOpen,
  onNavigatePage,
  turnHint,
}) {
  const [viewport, setViewport] = useState({
    w: typeof window !== 'undefined' ? window.innerWidth : 1920,
    h: typeof window !== 'undefined' ? window.innerHeight : 1080,
  });
  const isMobile = viewport.w < 768;

  useEffect(() => {
    const handleResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Scroll-driven page turns with flat zones and turn zones.
  // The book starts right behind the landing slide (bookStart 0.15) —
  // the same phases on desktop and mobile.
  // Each spread gets: flat zone (settled) + turn zone (flipping)
  // The last spread has no turn zone after it.
  const bookStart = 0.15;
  const bookEnd = 1.00;
  const bookRange = bookEnd - bookStart;

  const totalSpreads = Math.max(1, Math.ceil(pages.length / 2));

  // Each spread gets an equal slice. Within each slice:
  //   first 35% = flat (settled), last 65% = turn (flipping to next)
  // The last spread is 100% flat (no turn after it).
  const flatRatio = 0.35;

  const scrollSpread = useMemo(() => {
    if (scrollProgress <= bookStart) return 0;
    if (scrollProgress >= bookEnd) return totalSpreads - 1;
    const t = (scrollProgress - bookStart) / bookRange;
    const sliceSize = 1 / totalSpreads;
    return Math.min(totalSpreads - 1, Math.floor(t / sliceSize));
  }, [scrollProgress, totalSpreads]);

  // Turn progress within the current spread's turn zone (0 = flat, 1 = fully turned)
  const turnProgress = useMemo(() => {
    if (scrollProgress <= bookStart) return 0;
    if (scrollProgress >= bookEnd) return 0;
    const t = (scrollProgress - bookStart) / bookRange;
    const sliceSize = 1 / totalSpreads;
    const sliceStart = scrollSpread * sliceSize;
    const sliceT = (t - sliceStart) / sliceSize; // 0-1 within this spread's slice

    // Flat during first flatRatio, then turn during the rest
    if (scrollSpread >= totalSpreads - 1) return 0; // last spread, no turn
    if (sliceT <= flatRatio) return 0;
    const raw = Math.min(1, Math.max(0, (sliceT - flatRatio) / (1 - flatRatio)));
    // Ease-in-out for smoother turn
    return raw < 0.5 ? 4 * raw * raw * raw : 1 - Math.pow(-2 * raw + 2, 3) / 2;
  }, [scrollProgress, scrollSpread, totalSpreads]);

  // Mobile: single pages are scroll-driven, one page per slice of the book range.
  // Each slice: first half at rest, second half crossfades to the next page.
  const mobileFlat = 0.5;
  const mobilePos = useMemo(() => {
    const raw = ((scrollProgress - bookStart) / bookRange) * pages.length;
    return Math.max(0, Math.min(pages.length - 1, raw));
  }, [scrollProgress, pages.length]);
  const mobilePage = Math.floor(mobilePos);
  const mobileFrac = mobilePos - mobilePage;
  const mobileTurnP = useMemo(() => {
    if (mobileFrac <= mobileFlat) return 0;
    const raw = Math.min(1, (mobileFrac - mobileFlat) / (1 - mobileFlat));
    return raw < 0.5 ? 4 * raw * raw * raw : 1 - Math.pow(-2 * raw + 2, 3) / 2;
  }, [mobileFrac]);

  // Book dimensions — two A4 pages with a gap between them
  const { bookW, bookH, pageW, pageH, gap } = useMemo(() => {
    const vw = viewport.w;
    const vh = viewport.h;
    // Mobile: the single page fills ~92% of the screen (page aspect permitting)
    if (isMobile) {
      const fill = 0.92;
      const mW = Math.min(vw * fill, vh * fill * PAGE_ASPECT);
      const mH = mW / PAGE_ASPECT;
      return { bookW: mW, bookH: mH, pageW: mW, pageH: mH, gap: 0 };
    }
    const maxBookH = vh * 0.80;
    const gapFraction = 0;
    const maxBookW = vw * (isMobile ? 0.80 : 0.78);

    // Try fitting by height first
    let pH = maxBookH;
    let pW = pH * PAGE_ASPECT;
    let g = pW * gapFraction;
    let totalW = pW * 2 + g;

    // If too wide, fit by width
    if (totalW > maxBookW) {
      // pW * 2 + pW * gapFraction = maxBookW
      // pW * (2 + gapFraction) = maxBookW
      pW = maxBookW / (2 + gapFraction);
      pH = pW / PAGE_ASPECT;
      g = pW * gapFraction;
      totalW = pW * 2 + g;
    }

    // Whole-pixel page dimensions: fractional sizes make the composited 3D
    // turning page and the flat stacks round subpixels differently — visible
    // as a 1px shift on computed-position elements at the landing handoff.
    pW = Math.round(pW);
    pH = Math.round(pH);
    g = Math.round(g);
    totalW = pW * 2 + g;

    return { bookW: totalW, bookH: pH, pageW: pW, pageH: pH, gap: g };
  }, [viewport, isMobile]);

  // Intro slide: the whole book slides up from below until slideEnd — at
  // max zoom only the image item is on screen, so this reads as the
  // fullscreen image sliding in (desktop; mobile keeps its own layer)
  const slideEnd = 0.33;
  const slideTranslateY = useMemo(() => {
    if (scrollProgress >= slideEnd) return 0;
    const t = Math.max(0, scrollProgress / slideEnd);
    const eased = 1 - Math.pow(1 - t, 3);

    // How far the book must travel so the intro image fully clears the
    // bottom edge. On wide screens the max-zoom image covers the viewport
    // by width, so it is taller than the screen — one viewport height of
    // travel is not enough and the image would peek in at the landing page.
    let distance = viewport.h;
    if (!isMobile && bookH > 0 && pageW > 0) {
      const pageInset = 0.05;
      const contentW = pageW * (1 - 2 * pageInset);
      const itemW = 1.08 * contentW;
      const itemH = imgAspect > 0 ? itemW / imgAspect : itemW;
      const itemY = (pageInset + 0.1 * (1 - 2 * pageInset)) * pageH;
      const itemCenterY = itemY + itemH / 2;
      const maxScale = Math.max(viewport.w / itemW, viewport.h / itemH);
      const translateY = -maxScale * (itemCenterY - bookH / 2);
      const imageTop = viewport.h / 2 + translateY + (itemY - bookH / 2) * maxScale;
      distance = Math.max(viewport.h, viewport.h - imageTop);
    }
    return (1 - eased) * distance;
  }, [scrollProgress, viewport.w, viewport.h, bookH, pageW, pageH, imgAspect, isMobile]);

  // Book zoom-out: at bookZoom=0 the book is scaled and translated so the
  // right-page image item fills the viewport (we're "zoomed in" on it).
  // At bookZoom=1 the book is at resting size, centered.
  // The image item on the right page: x:-4%, y:10%, w:108% (Atelier Anthrazit).
  const bookTransform = useMemo(() => {
    // Mobile: no two-page zoom geometry to track, scale/fade the page in.
    // Ease-out so the motion responds immediately (the small scale range
    // makes an ease-in start look like nothing is happening).
    if (isMobile) {
      if (bookZoom >= 1) return { transform: 'scale(1)', transformOrigin: 'center center' };
      const ease = 1 - Math.pow(1 - bookZoom, 3);
      return {
        transform: `scale(${0.8 + 0.2 * ease})`,
        transformOrigin: 'center center',
        opacity: ease,
      };
    }
    if (bookZoom >= 1 || bookH === 0 || pageW === 0) {
      return { transform: 'scale(1)', transformOrigin: 'center center' };
    }

    // Item position and size on the right page (in book-local px)
    // Account for the 5% page inset (.sketchbook-page has inset: 5%)
    const pageInset = 0.05;
    const contentW = pageW * (1 - 2 * pageInset);
    const contentH = pageH * (1 - 2 * pageInset);
    const itemX = pageW + gap + (pageInset - 0.04 * (1 - 2 * pageInset)) * pageW;
    const itemY = (pageInset + 0.1 * (1 - 2 * pageInset)) * pageH;
    const itemW = 1.08 * contentW;
    // Item height depends on image aspect; use the item's natural aspect
    // from the loaded image. Fall back to square if unknown.
    const itemH = imgAspect > 0
      ? itemW / imgAspect
      : itemW;

    // Item center relative to book center (book-local coords)
    const itemCenterX = itemX + itemW / 2;
    const itemCenterY = itemY + itemH / 2;
    const bookCenterX = bookW / 2;
    const bookCenterY = bookH / 2;
    const offsetX = itemCenterX - bookCenterX;
    const offsetY = itemCenterY - bookCenterY;

    // Scale so the image fills the viewport completely (cover, not contain).
    // Use the larger scale so the image overflows — no paper visible at max zoom.
    const scaleByW = viewport.w / itemW;
    const scaleByH = viewport.h / itemH;
    const maxScale = Math.max(scaleByW, scaleByH);

    // At maxScale, the item fills the viewport. We need to translate so
    // the item center maps to the viewport center. Since the book is
    // centered by flexbox, the book center is already at viewport center.
    // After scaling around book center, the item center is at:
    //   viewportCenter + maxScale * offset
    // We need to translate by -maxScale * offset to bring it to viewport center.
    const maxTranslateX = -maxScale * offsetX;
    const maxTranslateY = -maxScale * offsetY;

    // Ease the zoom-out
    const ease = bookZoom < 0.5
      ? 4 * bookZoom * bookZoom * bookZoom
      : 1 - Math.pow(-2 * bookZoom + 2, 3) / 2;

    // Interpolate from max zoom to resting
    const scale = 1 + (maxScale - 1) * (1 - ease);
    const translateX = maxTranslateX * (1 - ease);
    const translateY = maxTranslateY * (1 - ease);

    // While the book slides in, everything above the image item is
    // clipped away so the intro reads as a clean fullscreen image. The
    // clip edge tracks the slide offset: as the zoom-out overlaps the
    // slide tail, the page above the photo is revealed at exactly its
    // natural zoom rate, and by the time the slide ends the edge has
    // reached the screen top — so releasing the clip is invisible.
    const clipY = Math.min(itemY, Math.max(0, bookH / 2 - (viewport.h / 2 + translateY) / scale));

    return {
      transform: `translate(${translateX}px, ${translateY + slideTranslateY}px) scale(${scale})`,
      transformOrigin: 'center center',
      clipPath: slideTranslateY > 0 ? `inset(${(clipY / pageH) * 100}% 0 0 0)` : undefined,
    };
  }, [bookZoom, bookW, bookH, pageW, pageH, gap, viewport.w, viewport.h, imgAspect, isMobile, slideTranslateY]);

  // Mobile: tap navigation
  const suppressClickRef = useRef(false);

  const navigateToPage = (page) => {
    if (page < 0 || page > pages.length - 1) return;
    onNavigatePage?.(page);
  };

  const handleTouchEnd = (e) => {
    // All touch navigation happens here; suppress the synthetic click that follows
    suppressClickRef.current = true;
    setTimeout(() => { suppressClickRef.current = false; }, 400);
    // Taps only turn the page when not on something interactable
    if (e.target.closest('.sketch-item-clickable, .sketch-more-btn, .sketch-filmstrip-window, .sketch-gallery-window, a')) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.changedTouches[0].clientX - rect.left;
    navigateToPage(mobilePage + (x > rect.width / 2 ? 1 : -1));
  };

  const handleClick = (e) => {
    if (suppressClickRef.current) return;
    // Don't turn the page when tapping interactive items (video, MORE, links,
    // plan toggle labels and its overlay sheet)
    if (e.target.closest('.sketch-item-clickable, .sketch-more-btn, .sketch-filmstrip-window, .sketch-gallery-window, .sketch-plan-toggle-labels, .sketch-plan-toggle-sheet, a')) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    navigateToPage(mobilePage + (x > rect.width / 2 ? 1 : -1));
  };

  if (!visible) return null;

  // Render a single item on a page
  // Hovering the model hint text reveals frames around the model boxes
  const [modelFramesVisible, setModelFramesVisible] = useState(false);

  const renderItem = (item, key, pageIndex) => {
    const style = {
      position: 'absolute',
      left: `${item.x}%`,
      top: `${item.y}%`,
      width: `${item.w}%`,
      transform: `rotate(${item.rotation}deg)`,
    };
    if (item.opacity != null) style.opacity = item.opacity;

    if (item.type === 'filmstrip') {
      return <FilmStrip key={key} strip={item.strip} frames={item.frames} style={style} />;
    }

    if (item.type === 'gallery') {
      return <Gallery key={key} images={item.images} aspect={item.aspect} style={style} />;
    }

    if (item.type === 'model') {
      return <ModelItem key={key} src={item.src} texture={item.texture} tile={item.tile} poster={item.poster} frameVisible={modelFramesVisible} frameInset={item.frameInset} style={{ ...style, aspectRatio: String(item.aspect || 1) }} />;
    }

    if (item.type === 'planToggle') {
      return <PlanToggle key={key} labels={item.labels} overlay={item.overlay} onImageOpen={onImageOpen} isMobile={isMobile} />;
    }

    if (item.type === 'gif') {
      // Gif-style video — autoplays muted on the page; hovering swaps in
      // the still analysis image (same aspect, exact overlay)
      const classes = ['sketch-item', 'sketch-item-image', 'sketch-gif'];
      if (item.noBg) classes.push('sketch-item-image-nobg');
      const gifStyle = item.shadow ? { ...style, boxShadow: item.shadow } : style;
      // behind: drop below the other items (z-index 0), like image items —
      // for videos whose box sits under overlapping neighbours
      if (item.behind) gifStyle.zIndex = 0;
      return (
        <div key={key} className={classes.join(' ')} style={gifStyle}>
          {item.taped && (() => {
            const holeColor = item.holeColor || holeColorFor(pageIndex);
            return (
              <>
                <div className="sketch-hole sketch-hole-tl" style={{ backgroundColor: holeColor }} />
                <div className="sketch-hole sketch-hole-tr" style={{ backgroundColor: holeColor }} />
                <div className="sketch-hole sketch-hole-bl" style={{ backgroundColor: holeColor }} />
                <div className="sketch-hole sketch-hole-br" style={{ backgroundColor: holeColor }} />
              </>
            );
          })()}
          <video src={item.video} className="sketch-image" autoPlay muted loop playsInline preload="auto" />
          {item.hoverImg && <img src={item.hoverImg} className="sketch-gif-hover-img" alt="" />}
        </div>
      );
    }

    if (item.type === 'image') {
      const classes = ['sketch-item', 'sketch-item-image'];
      if (item.noBg) classes.push('sketch-item-image-nobg');
      if (item.polaroid) classes.push('sketch-item-image-polaroid');
      if (item.print) classes.push('sketch-item-image-print');
      if (item.bringToFront) classes.push('sketch-item-bring-to-front');
      // noMobileOverlay: the overlay gallery stays desktop-only for this item
      const overlayActive = item.overlay && !(isMobile && item.noMobileOverlay);
      if (item.video || overlayActive) classes.push('sketch-item-clickable');
      if (item.frame) classes.push('sketch-item-framed');
      if (item.pileMember) classes.push('sketch-pile-member');
      const imageStyle = { ...style };
      // Linked image — fades in on hover instead of the clickable border;
      // the base opacity travels in a variable so the hover rule can win
      if (item.href) {
        classes.push('sketch-item-link');
        if (item.opacity != null) {
          delete imageStyle.opacity;
          imageStyle['--link-opacity'] = item.opacity;
        }
      }
      // zoom: content scales up inside the unchanged box — the box pins its
      // height to the given aspect so the layout stays put, and the clip
      // wrapper crops the overflow
      if (item.zoom) {
        imageStyle.aspectRatio = String(item.aspect || 1);
      }
      // behind: drop to the text layer (z-index 0) — first in DOM order,
      // so the text items paint above it
      if (item.behind) imageStyle.zIndex = 0;
      // z: resting stack order for bring-to-front items (hover still jumps to 100)
      if (item.z != null) imageStyle['--item-z'] = item.z;
      // holeInset moves the tape dots outward (CSS default: 3.5cqw)
      if (item.holeInset) imageStyle['--hole-inset'] = item.holeInset;
      if (item.shadow) imageStyle.boxShadow = item.shadow;
      // Flip card — front image turns around to reveal the back image/video
      if (item.flipImg || item.flipVideo) {
        return (
          <FlipCard
            key={key}
            front={isMobile && item.imgMobile ? item.imgMobile : item.img}
            back={item.flipImg}
            backVideo={item.flipVideo}
            backText={isMobile && item.flipTextMobile ? item.flipTextMobile : item.flipText}
            flipBox={item.flipBox}
            w={item.w}
            taped={item.taped}
            holeColor={item.holeColor || holeColorFor(pageIndex)}
            style={imageStyle}
          />
        );
      }
      // href: the image links out (opens in a new tab) instead of a plain div
      const Tag = item.href ? 'a' : 'div';
      const linkProps = item.href ? { href: item.href, target: '_blank', rel: 'noopener noreferrer' } : {};
      return (
        <Tag
          key={key}
          className={classes.join(' ')}
          style={imageStyle}
          {...linkProps}
          onClick={item.video ? () => onVideoOpen?.(item.video) : overlayActive ? () => {
            const set = item.overlaySet || [item.img];
            // overlayImg: the gallery image this item represents when its own
            // img is not part of the set (e.g. a composited polaroid frame)
            const key = item.overlayImg || item.img;
            onImageOpen?.(set, Math.max(0, set.indexOf(key)));
          } : undefined}
        >
          {item.taped && (() => {
            // Per-item override: light page dots vanish on white-background images
            const holeColor = item.holeColor || holeColorFor(pageIndex);
            return (
              <>
                <div className="sketch-hole sketch-hole-tl" style={{ backgroundColor: holeColor }} />
                <div className="sketch-hole sketch-hole-tr" style={{ backgroundColor: holeColor }} />
                <div className="sketch-hole sketch-hole-bl" style={{ backgroundColor: holeColor }} />
                <div className="sketch-hole sketch-hole-br" style={{ backgroundColor: holeColor }} />
              </>
            );
          })()}
          {item.frame && (
            <div className="sketch-frame" style={{ position: 'absolute', inset: item.frameLift ? `-${item.frameLift}cqw 0 0 0` : 0, border: '1px solid #cfcfcf' }} />
          )}
          {item.video && (
            <div className="sketch-play-btn"><div className="sketch-play-triangle" /></div>
          )}
          {item.zoom ? (
            <div className="sketch-zoom-clip">
              <img key={isMobile && item.imgMobile ? item.imgMobile : item.img} src={isMobile && item.imgMobile ? item.imgMobile : item.img} alt="" className="sketch-image" style={{ width: `${item.zoom * 100}%` }} />
            </div>
          ) : (
            <img key={isMobile && item.imgMobile ? item.imgMobile : item.img} src={isMobile && item.imgMobile ? item.imgMobile : item.img} alt="" className="sketch-image" />
          )}
        </Tag>
      );
    }

    if (item.type === 'arrow') {
      return (
        <div key={key} className="sketch-item sketch-item-arrow" style={style}>
          <svg viewBox="0 0 100 100" className="sketch-svg" preserveAspectRatio="none">
            <g stroke="#2a2a2a" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 50 C 20 40, 40 55, 60 45 S 85 50, 95 50" />
              <path d="M88 44 L 95 50 L 88 56" />
            </g>
          </svg>
        </div>
      );
    }

    if (item.type === 'pixel-arrow') {
      // Dotted pixel arrow — the book arrows' pixel head (slightly smaller)
      // on a pixel-dotted shaft; h spans the distance it points across
      const head = item.headSize || 36;
      const arrowStyle = { ...style, height: `${item.h}%` };
      return (
        <div key={key} className="sketch-item sketch-pixel-arrow" style={arrowStyle}>
          <div className="sketch-pixel-arrow-shaft" style={{ width: head * 0.2, '--dot': `${head * 0.2}px` }} />
          <svg width={head} height={head * 0.4} viewBox="0 0 20 8" fill="currentColor" shapeRendering="crispEdges">
            <path d="M4 0 H16 V4 H12 V8 H8 V4 H4 Z" />
          </svg>
        </div>
      );
    }

    if (item.type === 'sketch') {
      return (
        <div key={key} className="sketch-item sketch-item-sketch" style={style}>
          <svg viewBox="0 0 200 150" className="sketch-svg" preserveAspectRatio="xMidYMid meet">
            <g stroke="#2a2a2a" strokeWidth="0.8" fill="none" strokeLinecap="round" strokeLinejoin="round">
              <rect x="30" y="30" width="140" height="90" strokeWidth="1" />
              <line x1="30" y1="70" x2="100" y2="70" />
              <line x1="100" y1="30" x2="100" y2="120" />
              <line x1="100" y1="70" x2="170" y2="70" />
              <path d="M60 70 Q60 55 75 55" strokeWidth="0.5" />
              <path d="M100 95 Q115 95 115 80" strokeWidth="0.5" />
              <line x1="30" y1="20" x2="170" y2="20" strokeWidth="0.4" />
              <line x1="30" y1="16" x2="30" y2="24" strokeWidth="0.4" />
              <line x1="170" y1="16" x2="170" y2="24" strokeWidth="0.4" />
              <line x1="20" y1="30" x2="20" y2="120" strokeWidth="0.4" />
              <line x1="16" y1="30" x2="24" y2="30" strokeWidth="0.4" />
              <line x1="16" y1="120" x2="24" y2="120" strokeWidth="0.4" />
              <line x1="50" y1="135" x2="80" y2="135" strokeWidth="0.3" strokeDasharray="2 2" />
            </g>
          </svg>
        </div>
      );
    }

    if (item.type === 'text') {
      const textStyle = { ...style };
      if (item.font) textStyle.fontFamily = item.font;
      const itemFontSize = isMobile && item.fontSizeMobile != null ? item.fontSizeMobile : item.fontSize;
      if (itemFontSize) textStyle.fontSize = `calc(${itemFontSize}rem * var(--page-scale, 1))`;
      if (item.align) textStyle.textAlign = item.align;
      if (item.weight) textStyle.fontWeight = item.weight;
      if (item.opacity != null) textStyle.opacity = item.opacity;
      // An h box bottom-aligns the text: its lower edge sits at y + h.
      // vCenter centers it in the box instead.
      if (item.h) {
        textStyle.height = `${item.h}%`;
        textStyle.display = 'flex';
        textStyle.flexDirection = 'column';
        textStyle.justifyContent = item.vCenter ? 'center' : 'flex-end';
      }
      // The body needs its own inline size — .sketch-text-body's class
      // font-size overrides the inherited container size on desktop
      const bodyStyle = {};
      if (itemFontSize) bodyStyle.fontSize = `calc(${itemFontSize}rem * var(--page-scale, 1))`;
      if (item.bodySize) bodyStyle.fontSize = `calc(${item.bodySize}rem * var(--page-scale, 1))`;
      if (item.bodyLineHeight) bodyStyle.lineHeight = item.bodyLineHeight;
      const floatImg = item.floatImage;
      // hoverLight: pointer events on; the CSS lights the text on hover
      const textClasses = ['sketch-item', 'sketch-item-text'];
      if (item.hoverLight) textClasses.push('sketch-text-hoverlight');
      return (
        <div
          key={key}
          className={textClasses.join(' ')}
          style={textStyle}
          onMouseEnter={item.showModelFrames ? () => setModelFramesVisible(true) : undefined}
          onMouseLeave={item.showModelFrames ? () => setModelFramesVisible(false) : undefined}
        >
          {item.title && (() => {
            // The label before the first colon renders heavier (e.g. "MASTER THESIS:")
            // and the title breaks after it
            const ci = item.title.indexOf(':');
            // titleJustify stretches the second title line across the full box
            // width — it renders as its own block so the first line keeps its
            // natural alignment (text-align-last would also hit the <br> line)
            if (item.titleJustify && ci >= 0) {
              return (
                <div className="sketch-text-title">
                  <div><span className="sketch-text-title-strong">{item.title.slice(0, ci + 1)}</span></div>
                  <div style={{ textAlignLast: 'justify' }}>{item.title.slice(ci + 1)}</div>
                </div>
              );
            }
            const titleContent = ci < 0
              ? item.title
              : <><span className="sketch-text-title-strong">{item.title.slice(0, ci + 1)}</span><br />{item.title.slice(ci + 1)}</>;
            return <div className="sketch-text-title">{titleContent}</div>;
          })()}
          {floatImg && (
            <img
              src={floatImg.img}
              alt=""
              className="sketch-float-image"
              style={{
                float: floatImg.side || 'right',
                width: `${floatImg.w}%`,
                margin: floatImg.side === 'left' ? '0 0.5em 0 0' : '0 0 0.5em 0',
                marginTop: `${floatImg.marginTop || 0}%`,
              }}
            />
          )}
          {item.sizes ? (
            item.sizes.map((s, i) => (
              <div key={i} className="sketch-text-body" style={{ fontSize: `calc(${s}rem * var(--page-scale, 1))` }}>
                {item.text}
              </div>
            ))
          ) : (
            <div className="sketch-text-body" style={Object.keys(bodyStyle).length ? bodyStyle : undefined}>{renderInlineBold(item.text)}</div>
          )}
        </div>
      );
    }

    if (item.type === 'holes') {
      const holesStyle = { ...style };
      if (item.h) holesStyle.height = `${item.h}%`;
      const holeColor = holeColorFor(pageIndex);
      return (
        <div key={key} className="sketch-item sketch-holes" style={holesStyle}>
          {item.frame && (
            <div style={{ position: 'absolute', inset: 0, border: '1px solid #cfcfcf', opacity: 0.15 }} />
          )}
          <div className="sketch-hole sketch-hole-tl" style={{ backgroundColor: holeColor }} />
          <div className="sketch-hole sketch-hole-tr" style={{ backgroundColor: holeColor }} />
          <div className="sketch-hole sketch-hole-bl" style={{ backgroundColor: holeColor }} />
          <div className="sketch-hole sketch-hole-br" style={{ backgroundColor: holeColor }} />
        </div>
      );
    }

    if (item.type === 'cv') {
      const cvStyle = { ...style };
      // SKILLS heads are "Label: list" — the list behind the colon renders grey + light
      const renderCvHead = (entry) => {
        const head = entry.head;
        const ci = head.indexOf(':');
        if (ci < 0) return head;
        const list = head.slice(ci + 1);
        // Reference names render as links inside the grey list
        let parts = list;
        if (entry.links) {
          parts = [];
          let rest = list;
          entry.links.forEach((l, li) => {
            const at = rest.indexOf(l.text);
            if (at < 0) return;
            parts.push(rest.slice(0, at), <a key={li} href={l.href}>{l.text}</a>);
            rest = rest.slice(at + l.text.length);
          });
          parts.push(rest);
        }
        return <>{head.slice(0, ci + 1)}<span className="cv-skill-list">{parts}</span></>;
      };
      const cvFontSize = isMobile && item.fontSizeMobile != null ? item.fontSizeMobile : item.fontSize;
      if (cvFontSize) cvStyle.fontSize = `calc(${cvFontSize}rem * var(--page-scale, 1))`;
      return (
        <div key={key} className="sketch-item sketch-item-text sketch-cv" style={cvStyle}>
          {item.sections.map((sec, si) => (
            <div key={si} className="cv-section">
              <div className="cv-section-name">{sec.name}</div>
              {sec.entries.map((e, i) => (
                <div key={i} className="cv-entry">
                  <div className="cv-head">
                    <span className="cv-role">{!e.date ? renderCvHead(e) : e.head}</span>
                    {e.date && (
                      <>
                        <span className="cv-line" />
                        <span className="cv-date">{e.date}</span>
                      </>
                    )}
                  </div>
                  {e.desc && <div className="cv-desc">{e.desc}</div>}
                </div>
              ))}
            </div>
          ))}
        </div>
      );
    }

    if (item.type === 'button') {
      return (
        <div
          key={key}
          className="sketch-item sketch-more-btn"
          style={{ ...style, cursor: 'pointer' }}
          onClick={() => onMoreOpen?.(item.more)}
        >
          <span className="sketch-more-btn-label">{item.label}</span>
        </div>
      );
    }

    if (item.type === 'statement') {
      const statementStyle = { ...style };
      if (item.h) statementStyle.height = `${item.h}%`;
      // Font scales with the page so the statement fills its block
      const blockH = pageH * 0.9 * ((item.h || 100) / 100);
      statementStyle.fontSize = `${blockH * 0.16}px`;
      // blend: white text in difference blend — inverts per pixel against
      // whatever renders behind it (Minecraft-crosshair style)
      if (item.blend) {
        statementStyle.color = '#fff';
        statementStyle.mixBlendMode = 'difference';
      }
      // hoverFull: the statement becomes fully opaque while hovered
      const statementClasses = ['sketch-item', 'sketch-item-statement'];
      if (item.hoverFull) statementClasses.push('sketch-statement-hover');
      return (
        <div key={key} className={statementClasses.join(' ')} style={statementStyle}>
          {item.text.split('\n').map((line, i, all) => {
            const align = item.aligns?.[i];
            const lineStyle = align === 'left'
              ? { textAlign: 'left' }
              : i === 0 && all.length > 1
                ? { textAlign: 'right' }
                : i < all.length - 1
                  ? { textAlignLast: 'justify' }
                  : undefined;
            return (
              <div key={i} style={lineStyle}>
                {line}
              </div>
            );
          })}
        </div>
      );
    }

    if (item.type === 'pileoutline') {
      // One continuous border tracing the outline of a pile of rotated
      // rectangles, offset by a gap. A full-page SVG: the mask is the union
      // of the gap-expanded rects (white) minus the union of the
      // (gap - line)-expanded rects (black), so the fill shows only along
      // the pile's outer silhouette — one long line, gap included.
      const gapX = item.gap ?? 1.2;
      const gapY = gapX * PAGE_ASPECT;
      const lineX = item.line ?? 0.14;
      const lineY = lineX * PAGE_ASPECT;
      const outlineStyle = { ...style };
      if (item.h) outlineStyle.height = `${item.h}%`;
      outlineStyle.pointerEvents = 'none';
      const maskRects = item.rects.map((r, i) => {
        const h = (r.w * PAGE_ASPECT) / (item.aspect || 1);
        const cx = r.x + r.w / 2;
        const cy = r.y + h / 2;
        const rectAt = (dx, dy, fill) => (
          <rect
            key={`${i}-${fill}`}
            x={cx - r.w / 2 - dx}
            y={cy - h / 2 - dy}
            width={r.w + 2 * dx}
            height={h + 2 * dy}
            fill={fill}
            transform={`rotate(${r.r} ${cx} ${cy})`}
          />
        );
        return {
          outer: rectAt(gapX, gapY, '#fff'),
          inner: rectAt(Math.max(0, gapX - lineX), Math.max(0, gapY - lineY), '#000'),
        };
      });
      return (
        <div key={key} className="sketch-item sketch-pile-frame" style={outlineStyle}>
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" width="100%" height="100%">
            <defs>
              <mask id="sketch-pile-outline">
                {maskRects.map((r) => r.outer)}
                {maskRects.map((r) => r.inner)}
              </mask>
            </defs>
            <rect x="0" y="0" width="100" height="100" fill="#cfcfcf" mask="url(#sketch-pile-outline)" />
          </svg>
        </div>
      );
    }

    if (item.type === 'scrim') {
      // Soft dark backdrop for text over photos. Default: radial, fading out
      // at all edges. band: a solid strip as wide as the item, no fade
      const scrimStyle = { ...style };
      if (item.h) scrimStyle.height = `${item.h}%`;
      scrimStyle.background = item.band
        ? 'rgba(0, 0, 0, 0.45)'
        : 'radial-gradient(ellipse 50% 50% at 50% 50%, rgba(0, 0, 0, 0.45) 0%, rgba(0, 0, 0, 0.22) 55%, rgba(0, 0, 0, 0) 100%)';
      scrimStyle.pointerEvents = 'none';
      scrimStyle.zIndex = 0;
      return <div key={key} className="sketch-item" style={scrimStyle} />;
    }

    if (item.type === 'corner-text') {
      const align = item.align || 'left';
      const offset = item.x || 5;
      const cornerStyle = {
        ...style,
        textAlign: align,
        right: align === 'right' ? `${offset}%` : undefined,
        left: align === 'left' ? `${offset}%` : undefined,
        width: 'auto',
        maxWidth: '45%',
      };
      if (item.href) {
        return (
          <a key={key} href={item.href} className="sketch-item sketch-corner-text sketch-corner-link" style={cornerStyle}>
            {item.text}
          </a>
        );
      }
      return (
        <div key={key} className="sketch-item sketch-corner-text" style={cornerStyle}>
          {item.text}
        </div>
      );
    }

    return null;
  };

  // Font for all pages
  const fontForPage = () => "'tosh-a', sans-serif";

  // Paper texture for a page — pages can override via the `texture` field
  const pageTexture = (pageIndex) =>
    pages[pageIndex]?.texture || (pageIndex % 2 === 0 ? 'left_page' : 'right_page');
  const textureUrl = (pageIndex) => `url('${BASE}textures/${pageTexture(pageIndex)}.png')`;

  // Punched-hole color: reads as the page underneath in the stack —
  // black paper on white pages, paper color on black/dark pages
  // work.03 (spreads 6-7) and work.05 (spreads 9-10) use dark dots on
  // their black pages
  const holeColorFor = (pageIndex) => {
    const spread = Math.floor(pageIndex / 2);
    if (spread >= 6 && spread <= 7) return '#1d1d1d';
    if (spread >= 9 && spread <= 10) return '#1d1d1d';
    const tex = pageTexture(pageIndex);
    return tex.includes('black') || tex.includes('dark') ? '#cfcfcf' : '#1d1d1d';
  };

  // Text color per page paper: paper tone on black/dark pages, black-page tone on white
  const textColorFor = (pageIndex) => {
    const tex = pageTexture(pageIndex);
    return tex.includes('black') || tex.includes('dark') ? '#cfcfcf' : '#2e2e2e';
  };

  // Inject corner text items for a page based on spread metadata
  // Spread 0 (intro) has no corner text. All other spreads get:
  //   Left page:  top-left = "WORK.NN/NN" (total after the intro), top-right = year
  //   Right page: top-left = place, top-right = project title
  const cornerItemsForPage = (pageIndex, pages) => {
    const spread = Math.floor(pageIndex / 2);
    if (spread === 0) {
      // Spread 0: contact field in the upper right corner of the right page
      if (pageIndex % 2 === 0) return [];
      return [
        { type: 'corner-text', text: 'https://timmkr.space', href: 'https://timmkr.space', x: 1.4, y: 2, align: 'right' },
        { type: 'corner-text', text: 'tim.moedeker@gmail.com', href: 'mailto:tim.moedeker@gmail.com', x: 1.4, y: 4.3, align: 'right' },
        { type: 'corner-text', text: '+49 177 9000982', href: 'tel:+491779000982', x: 1.4, y: 6.6, align: 'right' },
      ];
    }
    const meta = pages[pageIndex]?.meta || pages[spread * 2]?.meta;
    if (!meta) return [];
    // Impressum page: the header switches the WORK counter for IMPRESSUM
    if (pages[pageIndex]?.impressum) {
      return [
        { type: 'corner-text', text: 'IMPRESSUM', x: 5, y: 2.5, align: 'left' },
        { type: 'corner-text', text: meta.year || '', x: 5, y: 2.5, align: 'right' },
      ];
    }
    const isLeft = pageIndex % 2 === 0;
    // Work number: multi-spread projects share meta.work; every other
    // spread is its own work. The label counts DISTINCT works up to this
    // spread, so a project spanning two spreads only advances the count once.
    const workIdFor = (s) => {
      const m = pages[s * 2]?.meta;
      return m?.work != null ? m.work : `s${s}`;
    };
    const ids = [];
    for (let s = 1; s <= spread; s++) {
      const id = workIdFor(s);
      if (!ids.includes(id)) ids.push(id);
    }
    const workNum = String(ids.length).padStart(2, '0');
    // Total: distinct works across all labelled spreads; the impressum is
    // not a work and does not count toward the total
    const lastSpread = Math.ceil(pages.length / 2) - 1;
    const allIds = [];
    for (let s = 1; s <= lastSpread; s++) {
      if (pages[s * 2]?.impressum) continue;
      const id = workIdFor(s);
      if (!allIds.includes(id)) allIds.push(id);
    }
    const totalWorks = allIds.length;
    if (isLeft) {
      return [
        { type: 'corner-text', text: `WORK.${workNum}/${String(totalWorks).padStart(2, '0')}`, x: 5, y: 2.5, align: 'left' },
        { type: 'corner-text', text: meta.year || '', x: 5, y: 2.5, align: 'right' },
      ];
    } else {
      return [
        { type: 'corner-text', text: meta.place || '', x: 5, y: 2, align: 'left' },
        { type: 'corner-text', text: meta.title || '', x: 5, y: 2, align: 'right' },
      ];
    }
  };

  const renderCorners = (pageIndex) => {
    if (pageIndex === undefined) return null;
    const corners = cornerItemsForPage(pageIndex, pages);
    if (corners.length === 0) return null;
    return (
      <div className="sketchbook-corners" style={{ '--page-text': textColorFor(pageIndex) }}>
        {corners.map((item, i) => renderItem(item, `corner-${i}`))}
      </div>
    );
  };

  const renderPage = (page, key, fontFamily, pageIndex) => {
    if (!page) return <div key={key} className="sketchbook-page sketchbook-page-empty" />;
    return (
      <div key={key} className="sketchbook-page" style={{ fontFamily, '--page-text': textColorFor(pageIndex) }}>
        {page.items?.map((item, i) => renderItem(isMobile && item.mobile ? { ...item, ...item.mobile } : item, i, pageIndex))}
      </div>
    );
  };

  if (isMobile) {
    const nextMobilePage = Math.min(pages.length - 1, mobilePage + 1);
    const isTurning = mobileTurnP > 0 && nextMobilePage !== mobilePage;
    return (
      <div className="sketchbook-container" style={{ '--hole-size': `${pageH * 0.0102}px`, '--page-scale': pageH / (isMobile ? REF_MOBILE_PAGE_H : REF_PAGE_H), transform: `translateY(${introSlideY})` }}>
        <div
          className="sketchbook-mobile"
          style={{
            width: `${pageW}px`,
            height: `${pageH}px`,
            ...bookTransform,
          }}
          onClick={handleClick}
          onTouchEnd={handleTouchEnd}
        >
          <div
            className="sketchbook-mobile-layer"
            style={{
              backgroundImage: `url('${BASE}textures/${pageTexture(mobilePage)}.png')`,
              transform: `translateX(${-6 * mobileTurnP}%)`,
            }}
          >
            {renderPage(pages[mobilePage], 'mobile', fontForPage(mobilePage), mobilePage)}
            {renderCorners(mobilePage)}
          </div>
          {isTurning && (
            <div
              className={`sketchbook-mobile-layer${mobileTurnP > 0.5 ? '' : ' sketch-layer-inactive'}`}
              style={{
                backgroundImage: `url('${BASE}textures/${pageTexture(nextMobilePage)}.png')`,
                transform: `translateX(${6 * (1 - mobileTurnP)}%)`,
                opacity: mobileTurnP,
              }}
            >
              {renderPage(pages[nextMobilePage], 'mobile-next', fontForPage(nextMobilePage), nextMobilePage)}
              {renderCorners(nextMobilePage)}
            </div>
          )}
          <div className="sketchbook-page-indicator">
            {mobilePage + 1} / {pages.length}
          </div>
        </div>
      </div>
    );
  }

  // Desktop: two page stacks with a gap.
  // During a turn, the turning page flips from right to left:
  //   - front shows current right page (being flipped away)
  //   - back shows next left page (revealed as it lands)
  // Underneath, both stacks show the destination spread.
  const leftIndex = scrollSpread * 2;
  const rightIndex = leftIndex + 1;

  const nextSpread = Math.min(totalSpreads - 1, scrollSpread + 1);
  const nextLeftIndex = nextSpread * 2;
  const nextRightIndex = nextLeftIndex + 1;

  const isTurning = scrollSpread < totalSpreads - 1
    && ((turnProgress > 0 && turnProgress < 1) || turnProgress >= 1);

  // The left stack underneath switches to the next spread by the turn's
  // halfway point — once the turning page passes edge-on, the new spread
  // is fully visible underneath it.
  const underT = Math.min(1, Math.max(0, (turnProgress - 0.4) / 0.1));

  // During a turn:
  //   - Left page underneath: crossfades from current left to next left
  //   - Right page underneath: shows next right page (destination)
  //   - Turning page front: current right page (being flipped away)
  //   - Turning page back: next left page (revealed as it lands on left)
  const displayRightUnderneath = isTurning ? nextRightIndex : rightIndex;




  // The turning page's shadow is only cast while the page is lifted. Flat
  // at mount/landing it must be zero, or it darkens the page underneath.
  const turningShadow = (tp) => {
    const k = Math.sin(Math.PI * tp);
    return `0 20px 60px -10px rgba(0, 0, 0, ${(0.6 * k).toFixed(3)}), 0 8px 20px -4px rgba(0, 0, 0, ${(0.4 * k).toFixed(3)})`;
  };

  // Landing grace: when the turn ends, keep the turning page rendered,
  // snapped perfectly flat, with no shadow, fading out over the identical
  // stack content beneath. The stack swaps and repaints while covered, so
  // the 3D layer is never torn down over visible content.
  const lastTurnRef = useRef(null);
  if (isTurning) lastTurnRef.current = { front: rightIndex, back: nextLeftIndex, tp: turnProgress };
  const [landingTurn, setLandingTurn] = useState(false);
  const [landingFade, setLandingFade] = useState(false);
  const wasTurningRef = useRef(false);
  useLayoutEffect(() => {
    if (wasTurningRef.current && !isTurning && lastTurnRef.current) {
      // Backward landings only: the right stack remounts its content there
      // (a different page), and the flat turning page covers it while it
      // paints. Forward landings reuse the crossfade layer — no remount, no
      // grace needed. A forward grace lingered as a 3D-composited layer
      // whose rasterization differs subtly from the flat stack — visible
      // as a shadow pop as it faded.
      if (lastTurnRef.current.tp <= 0.5) {
        setLandingTurn(true);
        setLandingFade(false);
        const t1 = setTimeout(() => setLandingFade(true), 130);
        const t2 = setTimeout(() => {
          setLandingTurn(false);
          setLandingFade(false);
        }, 260);
        wasTurningRef.current = isTurning;
        return () => { clearTimeout(t1); clearTimeout(t2); };
      }
    }
    wasTurningRef.current = isTurning;
  }, [isTurning]);

  // Prefetch model files for the current and adjacent spreads while the
  // book is settled — the network cost is paid during idle, so turning
  // onto a model page never waits on fetches. Delayed so the settled
  // page's own content (images, videos) finishes loading first — the
  // model fetches are large and would otherwise starve them.
  useEffect(() => {
    if (isTurning || landingTurn) return;
    const timer = setTimeout(() => {
      const idxs = new Set();
      if (isMobile) {
        idxs.add(mobilePage);
        if (mobilePage > 0) idxs.add(mobilePage - 1);
        if (mobilePage < pages.length - 1) idxs.add(mobilePage + 1);
      } else {
        idxs.add(scrollSpread * 2);
        idxs.add(scrollSpread * 2 + 1);
        if (scrollSpread > 0) {
          idxs.add(scrollSpread * 2 - 2);
          idxs.add(scrollSpread * 2 - 1);
        }
        if (scrollSpread < totalSpreads - 1) {
          idxs.add(scrollSpread * 2 + 2);
          idxs.add(scrollSpread * 2 + 3);
        }
      }
      // Posters first — the video preview images are tiny and must be
      // ready the moment the page lands
      idxs.forEach((i) => {
        (pages[i]?.items || []).forEach((item) => {
          if (item.poster) prefetchModelFile(item.poster);
          if (item.type === 'model' && item.poster) prefetchModelFile(item.poster);
        });
      });
      idxs.forEach((i) => {
        (pages[i]?.items || []).forEach((item) => {
          if (item.img) prefetchModelFile(item.img);
          if (item.hoverImg) prefetchModelFile(item.hoverImg);
          if (item.type === 'model') {
            if (item.src) prefetchModelFile(item.src);
            if (item.texture) prefetchModelFile(item.texture);
          }
        });
      });
    }, 1500);
    return () => clearTimeout(timer);
  }, [scrollSpread, mobilePage, isMobile, isTurning, landingTurn, pages, totalSpreads]);

return (
    <div className="sketchbook-container" style={{ '--hole-size': `${pageH * 0.0102}px`, '--page-scale': pageH / (isMobile ? REF_MOBILE_PAGE_H : REF_PAGE_H), transform: `translateY(${introSlideY})` }}>
      <div
        className="sketchbook"
        style={{
          width: `${bookW}px`,
          height: `${bookH}px`,
          ...bookTransform,
        }}
      >
        {/* Left page stack — crossfades from current to next left during turn */}
        <div
          className="sketchbook-page-stack sketchbook-page-stack-left"
          style={{ width: `${pageW}px`, height: `${pageH}px`, backgroundImage: textureUrl(leftIndex), transform: turnHint === 'back' ? 'perspective(2000px) rotateY(3deg)' : undefined, transformOrigin: 'right center', transition: 'transform 0.25s ease-out' }}
        >
          <>
            <div
              key={`left-page-${leftIndex}`}
              style={{ position: 'absolute', inset: 0, opacity: isTurning ? 1 - underT : 1, backgroundImage: textureUrl(leftIndex), backgroundSize: '100% 100%' }}
            >
              {renderPage(pages[leftIndex], `left-page-${leftIndex}`, fontForPage(leftIndex), leftIndex)}
              {renderCorners(leftIndex)}
            </div>
            {isTurning && (
              <div
                key={`left-page-${nextLeftIndex}`}
                className={underT > 0.5 ? undefined : 'sketch-layer-inactive'}
                style={{ position: 'absolute', inset: 0, opacity: underT, backgroundImage: textureUrl(nextLeftIndex), backgroundSize: '100% 100%' }}
              >
                {renderPage(pages[nextLeftIndex], `left-page-${nextLeftIndex}`, fontForPage(nextLeftIndex), nextLeftIndex)}
                {renderCorners(nextLeftIndex)}
              </div>
            )}
          </>
          {/* Baked gutter shadow — the neighboring stack's spine-side shadow,
              rendered as part of the page itself so it turns with the page and
              can never pop at the landing handoff. The div sits beyond the spine;
              the container's overflow clips it, leaving only the leftward bleed. */}
          <div
            style={{
              position: 'absolute',
              top: 0,
              left: '100%',
              width: `${pageW}px`,
              height: `${pageH}px`,
              boxShadow: '0 20px 60px -10px rgba(0, 0, 0, 0.6), 0 8px 20px -4px rgba(0, 0, 0, 0.4)',
              pointerEvents: 'none',
            }}
          />
        </div>

        {/* Gap between stacks */}
        <div style={{ width: `${gap}px` }} />

        {/* Right page stack — not rendered when the spread has no right page
            (the impressum ends the book on a single left page) */}
        {pages[displayRightUnderneath] && (
        <div
          className="sketchbook-page-stack sketchbook-page-stack-right"
          style={{ width: `${pageW}px`, height: `${pageH}px`, backgroundImage: textureUrl(displayRightUnderneath), transform: turnHint === 'forward' ? 'perspective(2000px) rotateY(-3deg)' : undefined, transformOrigin: 'left center', transition: 'transform 0.25s ease-out' }}
        >
          {/* Underneath: the destination right page */}
          {renderPage(pages[displayRightUnderneath], 'right-under', fontForPage(displayRightUnderneath), displayRightUnderneath)}
          {renderCorners(displayRightUnderneath)}
        </div>
        )}

        {/* Turning page — positioned over the right stack, not clipped by
            it. During the landing grace it stays rendered, snapped perfectly
            flat (a tilted freeze renders its content larger through the
            perspective — visible as a size twitch), shadowless, carrying
            the page headers, and fades out over the identical stack
            content instead of being torn down. */}
        {(isTurning || landingTurn) && (() => {
          const st = isTurning
            ? { front: rightIndex, back: nextLeftIndex, tp: turnProgress }
            : { ...lastTurnRef.current, tp: lastTurnRef.current.tp > 0.5 ? 1 : 0 };
          if (!st) return null;
          return (
            <div
              className="sketchbook-page-turning"
              style={{
                transform: `perspective(2000px) rotateY(${-st.tp * 180}deg)`,
                width: `${pageW}px`,
                height: `${pageH}px`,
                left: `${pageW + gap}px`,
                opacity: !isTurning && landingFade ? 0 : 1,
                transition: !isTurning && landingTurn ? 'transform 100ms ease-out, opacity 120ms linear, box-shadow 100ms linear' : undefined,
              }}
            >
              <div className="sketchbook-page-turning-front" style={{ backgroundImage: textureUrl(st.front), visibility: st.tp < 0.5 ? 'visible' : 'hidden', boxShadow: turningShadow(st.tp) }}>
                {renderPage(pages[st.front], 'turn-front', fontForPage(st.front), st.front)}
                {renderCorners(st.front)}
              </div>
              <div className="sketchbook-page-turning-back" style={{ backgroundImage: textureUrl(st.back), visibility: st.tp < 0.5 ? 'hidden' : 'visible', boxShadow: turningShadow(st.tp) }}>
                {renderPage(pages[st.back], 'turn-back', fontForPage(st.back), st.back)}
                {renderCorners(st.back)}
                {/* Baked gutter shadow — the neighboring stack's spine-side shadow,
                    rendered as part of the page itself so it turns with the page and
                    can never pop at the landing handoff. The div sits beyond the spine;
                    the container's overflow clips it, leaving only the leftward bleed. */}
                <div
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: '100%',
                    width: `${pageW}px`,
                    height: `${pageH}px`,
                    boxShadow: '0 20px 60px -10px rgba(0, 0, 0, 0.6), 0 8px 20px -4px rgba(0, 0, 0, 0.4)',
                    pointerEvents: 'none',
                  }}
                />
              </div>
            </div>
          );
        })()}
      </div>
    </div>
  );
}
