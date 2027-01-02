import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from './IconButton';
import { MaskControls } from './MaskControls';
import { MaskOverlay } from './MaskOverlay';
import { MaskPairControls } from './MaskPairControls';
import { MaskScoreReview } from './MaskScoreReview';
import type { Copy } from './copy';
import { ORIGINAL_DISPLAY, reducePreviewNoise, type DisplayAdjustments } from './displayAdjustments';
import { MAX_FREQUENCY_SIDE, supportsFrequency } from './frequency';
import type { BinaryMask } from './maskWire';
import type { MaskMorphology } from './maskMorphology';
import { applyMaskPair, isCurrentMaskPair, previewMaskPair, type MaskPairOperation, type MaskPairPreview } from './maskPairs';
import { applyMaskSplit, isCurrentMaskSplit, isMaskSplitSeed, splitMask, type MaskSplitError, type MaskSplitParts } from './maskSplit';
import { hasOpenPopover, isSpace, wheelAction, type HeldSpace, type WheelMode } from './navigation';
import { visibleDistribution } from './particleSamples';
import type { ParticleSizeDistribution } from './particleStatistics';
import { PolygonMeasurements } from './PolygonMeasurements';
import { ScaleImageExport } from './PolygonExports';
import { appendPolygon, editPolygons, removeAnnotation, measurePolygon, stepHistory, type EditorState, type MaskAnnotation, type Point, type Polygon } from './polygon';
import { maskSizeSupported } from './polygonExport';
import { PreviewError, type Preview } from './preview';
import { usePreviewTiles } from './previewTiles';
import { ScaleBarCalibration } from './ScaleBarCalibration';
import { canAcceptMask, preservesSessionGeometry } from './session';
import { FIT, fitScale, pan, zoomAt, type Transform } from './transform';
import { useFrequencyPreview } from './useFrequencyPreview';
import { useMaskTools } from './useMaskTools';

export type FileFeedback = {
  notice?: { key: Extract<keyof Copy, `session${string}` | `replacement${string}`>; error?: boolean };
  pending?: boolean;
  error?: unknown;
};

type EditContext = { hidden: ReadonlySet<number>; geometryEditing?: boolean };

type Props = {
  lab?: boolean;
  labProposal?: BinaryMask;
  id: 'A' | 'B';
  active: boolean;
  rail: HTMLDivElement | null;
  inspector: HTMLDivElement | null;
  outlineSelectionEnabled: boolean;
  inspectorVisible: boolean;
  revealInspector: () => void;
  compare: boolean;
  duplicateName: boolean;
  image?: Preview;
  token: string | null;
  suggestionScope: string;
  suggestionDisabled: boolean;
  currentSuggestion: () => boolean;
  view: Transform;
  display: DisplayAdjustments;
  setDisplay: (value: DisplayAdjustments) => void;
  editor: EditorState;
  maskOpacity: number;
  setMaskOpacity: (opacity: number) => void;
  maskScoreThreshold: string;
  setMaskScoreThreshold: (threshold: string) => void;
  hidden: ReadonlySet<number>;
  toggleVisibility: (id: number) => void;
  t: Copy;
  lang: string;
  wheelMode: WheelMode;
  heldSpace: RefObject<HeldSpace | null>;
  activate: () => void;
  open: () => void;
  save: () => void;
  load: () => void;
  recovery?: ReactNode;
  recoveryError?: string;
  fileBusy: boolean;
  geometryEditing: boolean;
  fileFeedback: FileFeedback;
  update: (change: (view: Transform) => Transform) => void;
  geometryActivity: (active: boolean) => void;
  changeEditor: (change: (editor: EditorState, context: EditContext) => EditorState) => void;
};

type Drag = { pointer: number } & (
  { kind: 'pan'; x: number; y: number; moved: boolean; outline: number | null; temporary: boolean }
  | { kind: 'vertex'; polygon: Polygon; index: number; offsetX: number; offsetY: number }
  | { kind: 'split'; x: number; y: number; seed: Point }
);

type SplitMode = {
  target: MaskAnnotation;
  polygons: EditorState['polygons'];
  scope: string;
  cursor: Point;
  first?: Point;
  preview?: { second: Point; parts: MaskSplitParts };
  error?: MaskSplitError;
};

const arrows: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};
const vertexRadius = 5;
const vertexFocusInset = vertexRadius + 2;

function pointString(points: Point[]) {
  return points.map(({ x, y }) => `${x},${y}`).join(' ');
}

export function previewErrorText(error: unknown, t: Copy) {
  const labels: Record<number, string> = {
    401: t.launcher, 403: t.forbidden, 413: t.tooLarge, 415: t.unsupported, 422: t.invalid,
  };
  if (!(error instanceof PreviewError)) return t.failed;
  const label = labels[error.status] ?? t.failed;
  return error.message ? `${label} ${error.message}` : label;
}

export function Pane({ lab, labProposal, id, active, rail, inspector, outlineSelectionEnabled, inspectorVisible, revealInspector, compare, duplicateName, image, view, editor, hidden, toggleVisibility, t, lang, wheelMode, heldSpace, activate, open, save, load, recovery, recoveryError, fileBusy, geometryEditing, fileFeedback: { pending, error, notice }, update, changeEditor: updateEditor, geometryActivity,
  token, suggestionScope, suggestionDisabled, currentSuggestion, display, setDisplay, maskOpacity, setMaskOpacity,
  maskScoreThreshold, setMaskScoreThreshold }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const details = useRef<HTMLDivElement>(null);
  const imageNode = useRef<HTMLImageElement>(null);
  const noiseLayer = useRef<HTMLCanvasElement>(null);
  const [noiseStatus, setNoiseStatus] = useState<'original' | 'ready' | 'error'>('original');
  const drag = useRef<Drag | null>(null);
  const spaceEdit = useRef(false);
  const gestureScale = useRef<number | null>(null);
  const captured = useRef<{ pointer: number; rect: DOMRectReadOnly } | null>(null);
  const finishVertexOnUnmount = useRef(() => {
    if (drag.current?.kind === 'vertex') geometryActivity(false);
  });
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [cursor, setCursor] = useState<Point | null>(null);
  const [preview, setPreview] = useState<{ id: number; points: Point[]; pixels: number | null } | null>(null);
  const identity = useRef<HTMLSpanElement>(null);
  const nameText = useRef<HTMLSpanElement>(null);
  const [truncated, setTruncated] = useState(false);
  const [polygonWarning, setPolygonWarning] = useState<{ key: 'polygonError' | 'geometrySessionLimit' } | null>(null);
  const scale = image ? fitScale(size.width, size.height, image.width, image.height) : 0;
  const draft = editor.draft;
  const editingEnabled = active && outlineSelectionEnabled;
  const canUseMaskTools = editingEnabled && inspectorVisible && !suggestionDisabled;
  const supportsMasks = !!image && maskSizeSupported(image.width, image.height);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [statisticsOpen, setStatisticsOpen] = useState(false);
  const [weighting, setWeighting] = useState<ParticleSizeDistribution['weighting']>('count');
  const [bin, setBin] = useState<ParticleSizeDistribution['histogram'][number] | null>(null);
  const showStatistics = statisticsOpen && !!inspector && !!image;
  const distribution = useMemo(() => showStatistics ? visibleDistribution({
    polygons: editor.polygons, calibration: editor.calibration, hidden,
  }, weighting) : null, [showStatistics, editor.polygons, editor.calibration, hidden, weighting]);
  const canHighlight = !draft && !geometryEditing;
  const activeBin = canHighlight && bin && distribution?.histogram.includes(bin) ? bin : null;
  const highlighted = useMemo(() => activeBin ? new Set(activeBin.ids) : null, [activeBin]);

  useLayoutEffect(() => {
    setBin(null);
  }, [distribution, editor.overlay, canHighlight]);

  const polygons = editor.polygons.filter((item): item is Polygon => 'points' in item && !hidden.has(item.id));
  const selected = polygons.find(polygon => polygon.id === editor.selected);
  const tools = useMaskTools({ image, token, scope: suggestionScope, current: currentSuggestion,
    editor, hidden, change: changeEditor, strokeActivity: geometryActivity });
  const [splitMode, setSplitMode] = useState<SplitMode | null>(null);
  const canEditMask = canUseMaskTools && !geometryEditing && tools.canMorph;
  const splitEnabled = canEditMask && editor.overlay && !tools.tool && !tools.canSuggest
    && !tools.candidates.length && (tools.selected?.pixels ?? 0) >= 2;
  const split = splitEnabled && splitMode && splitMode.scope === suggestionScope
    && splitMode.polygons === editor.polygons && isCurrentMaskSplit(editor, hidden, splitMode.target) ? splitMode : null;
  const splitFits = useMemo(() => splitEnabled && !!image && canAcceptMask(image, editor),
    [splitEnabled, image, editor.polygons, editor.nextId]);
  const morphologyEnabled = canEditMask && !split;
  const [otherMaskId, setOtherMaskId] = useState<number | null>(null);
  const [pairPreview, setPairPreview] = useState<MaskPairPreview | 'limit' | null>(null);
  const maskOptions = editor.overlay && tools.selected ? editor.polygons.filter((item): item is MaskAnnotation =>
    'mask' in item && item.id !== editor.selected && !hidden.has(item.id)) : [];
  const otherMask = maskOptions.find(item => item.id === otherMaskId);
  const pairEnabled = morphologyEnabled && !tools.tool;
  const pair = pairEnabled && pairPreview && pairPreview !== 'limit' && pairPreview.other === otherMask
    && isCurrentMaskPair(editor, hidden, pairPreview) ? pairPreview : null;

  useLayoutEffect(() => {
    if (splitMode && !split) {
      if (drag.current?.kind === 'split') interruptGeometry();
      setSplitMode(null);
    }
  }, [splitMode, split]);

  useLayoutEffect(() => {
    setOtherMaskId(null);
  }, [editor.selected, editor.overlay, suggestionScope]);

  useLayoutEffect(() => {
    if (!otherMask) setOtherMaskId(null);
    setPairPreview(null);
  }, [otherMask, tools.selected, pairEnabled, suggestionScope]);

  function previewPair() {
    if (!image || !otherMask || !canUsePair()) return;
    setPairPreview(pair ? null : previewMaskPair(editor, hidden, image, otherMask.id));
  }

  function canUsePair() {
    return pairEnabled && currentSuggestion() && !drag.current && !tools.gesture.current && !hasOpenPopover();
  }

  const inspectorEditDisabled = suggestionDisabled || !!draft || geometryEditing || !!split || !!tools.tool;
  function canEditFromInspector() {
    return !inspectorEditDisabled && currentSuggestion() && !drag.current && !tools.gesture.current;
  }

  function applyPair(operation: MaskPairOperation) {
    if (!pair || !canUsePair()) return false;
    let applied = false;
    changeEditor((old, context) => {
      if (context.geometryEditing) return old;
      const next = applyMaskPair(old, context.hidden, pair, operation);
      if (!next) {
        setPairPreview('limit');
        return old;
      }
      applied = next !== old;
      return next;
    });
    if (applied && operation === 'merge' && maskOptions.length === 1) viewport.current?.focus({ preventScroll: true });
    return applied;
  }

  function morph(operation: MaskMorphology) {
    if (morphologyEnabled && !drag.current && !hasOpenPopover()) tools.morph(operation);
  }

  function canUseSplit() {
    return splitEnabled && currentSuggestion() && !drag.current && !tools.gesture.current && !hasOpenPopover();
  }

  function startSplit() {
    if (!imageNode.current || !viewport.current || !tools.selected || split || !splitFits || !canUseSplit()) return;
    const { left, top, width, height } = viewport.current.getBoundingClientRect();
    const rect = imageNode.current.getBoundingClientRect();
    const cursor = pixelPoint(sourcePoint(left + width / 2, top + height / 2, rect));
    setSplitMode({ target: tools.selected, polygons: editor.polygons, scope: suggestionScope, cursor });
    viewport.current.focus();
  }

  function placeSplitSeed(point: Point) {
    if (!split || split.preview || !canUseSplit()) return;
    const mode = { ...split, cursor: point, error: undefined };
    if (!isMaskSplitSeed(split.target.mask, point)) {
      setSplitMode({ ...mode, error: 'seed' });
    } else if (!split.first) {
      setSplitMode({ ...mode, first: point });
    } else {
      const result = splitMask(split.target.mask, split.first, point);
      setSplitMode(typeof result === 'string' ? { ...mode, error: result }
        : { ...mode, preview: { second: point, parts: result } });
    }
  }

  function stopSplit() {
    if (drag.current?.kind === 'split') interruptGeometry();
    setSplitMode(null);
    viewport.current?.focus({ preventScroll: true });
  }

  function commitSplit() {
    if (!image || !split?.preview || !splitFits || !canUseSplit()) return;
    const { parts } = split.preview;
    changeEditor((old, context) => {
      if (context.geometryEditing || old.polygons !== split.polygons) return old;
      const next = applyMaskSplit(old, context.hidden, image, split.target, parts);
      if (!next) setPolygonWarning({ key: 'geometrySessionLimit' });
      return next ?? old;
    });
    stopSplit();
  }

  const renderedScale = scale * view.zoom;
  const imageStyle = image && {
    width: image.width * renderedScale, height: image.height * renderedScale,
    transform: `translate(calc(-50% + ${view.x * scale}px), calc(-50% + ${view.y * scale}px))`,
  };
  const { beforeAfter, divider } = display;
  // Use one viewport-space boundary for both clips, snapped away from fractional CSS pixels.
  const comparisonStyle = beforeAfter ? {
    '--display-divider': divider === 100 ? '100%' : `${Math.round(size.width * divider / 100)}px`,
  } as CSSProperties : undefined;
  const denoised = display.denoise && noiseStatus === 'ready';
  const frequencySupported = image && supportsFrequency(image.width, image.height);
  const filtering = display.frequency !== 'off';
  const frequency = useFrequencyPreview(image, display,
    denoised ? noiseLayer : display.denoise && noiseStatus === 'original' ? null : imageNode);
  const filtered = filtering && frequency.status === 'ready';
  const frequencyError = frequency.status === 'error';
  const contrast = display.contrast === ORIGINAL_DISPLAY.contrast ? undefined : `contrast(${display.contrast}%)`;
  const tiles = usePreviewTiles(image, imageNode, filtered ? frequency.layer : denoised ? noiseLayer : imageNode,
    size, view, beforeAfter);
  const hideSource = tiles.enabled || denoised || filtered;

  useEffect(() => {
    const source = imageNode.current;
    const canvas = noiseLayer.current;
    if (!display.denoise || !image || !source || !canvas) {
      setNoiseStatus('original');
      return;
    }
    let current = true;
    void source.decode().then(() => {
      if (!current) return;
      const { width, height } = image;
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('Canvas 2D unavailable');
      context.drawImage(source, 0, 0);
      const pixels = context.getImageData(0, 0, width, height);
      reducePreviewNoise(pixels);
      context.putImageData(pixels, 0, 0);
      setNoiseStatus('ready');
    }).catch(() => {
      if (!current) return;
      canvas.width = canvas.height = 0;
      setNoiseStatus('error');
    });
    return () => {
      current = false;
      canvas.width = canvas.height = 0;
    };
  }, [image, display.denoise]);

  const visiblePolygons = editor.polygons.map(polygon =>
    preview?.id === polygon.id && preview.pixels !== null
      ? { ...polygon, pixels: preview.pixels } : polygon);

  useLayoutEffect(() => {
    const container = identity.current;
    const text = nameText.current;
    if (!container || !text) return;
    const measure = () => setTruncated(text.getBoundingClientRect().width > container.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [image, compare, lang]);

  useLayoutEffect(() => {
    const node = viewport.current;
    const focused = document.activeElement;
    if (node?.contains(focused) && focused?.matches('[data-vertex][tabindex="-1"]')) {
      node.focus({ preventScroll: true });
    }
  });

  useLayoutEffect(() => finishVertexOnUnmount.current, []);

  useLayoutEffect(() => {
    if (!editingEnabled || (!canUseMaskTools && tools.tool)) {
      spaceEdit.current = false;
      interruptGeometry();
    }
  }, [editingEnabled, canUseMaskTools, tools.tool]);

  useLayoutEffect(() => {
    if (polygonWarning && details.current) details.current.scrollTop = 0;
  }, [polygonWarning]);

  useLayoutEffect(() => {
    if ((pending || error != null || notice || recoveryError) && details.current) details.current.scrollTop = 0;
  }, [pending, error, notice, recoveryError]);

  useLayoutEffect(() => {
    const node = viewport.current!;
    // A session restore remounts this pane. Keep the image at its fitted
    // dimensions on the first paint, before the observer's first callback.
    const { width, height } = node.getBoundingClientRect();
    setSize({ width, height });
    const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => setSize({ width, height }));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const resetNavigationInput = () => {
      spaceEdit.current = false;
      gestureScale.current = null;
    };
    window.addEventListener('blur', resetNavigationInput);
    return () => window.removeEventListener('blur', resetNavigationInput);
  }, []);

  useEffect(() => {
    const node = viewport.current!;
    const zoomFrom = (factor: number, rect: DOMRectReadOnly, x?: number, y?: number) =>
      update(old => zoomAt(old, factor,
        x === undefined ? 0 : x - rect.left - rect.width / 2,
        y === undefined ? 0 : y - rect.top - rect.height / 2, scale));
    const wheel = (event: WheelEvent) => {
      if (!scale || event.metaKey || event.defaultPrevented) return;
      // Read deltaMode first because some browsers adapt delta units on access.
      const { deltaMode, deltaX, deltaY } = event;
      if (!deltaX && !deltaY) return;
      event.preventDefault();
      if (captured.current || (event.ctrlKey && gestureScale.current !== null)) return;
      if (heldSpace.current) heldSpace.current.used = true;
      const rect = node.getBoundingClientRect();
      const unitY = deltaMode === 1 ? 16 : deltaMode === 2 ? rect.height : 1;
      if (wheelAction(event, wheelMode) === 'pan') {
        const unitX = deltaMode === 2 ? rect.width : unitY;
        update(old => pan(old, -deltaX * unitX, -deltaY * unitY, scale));
      } else if (deltaY) {
        const factor = Math.exp(-Math.max(-300, Math.min(300, deltaY * unitY)) * 0.002);
        zoomFrom(factor, rect, event.clientX, event.clientY);
      }
    };
    const gestureStart = (event: Event) => {
      if (!scale || event.defaultPrevented) return;
      event.preventDefault();
      if (heldSpace.current) heldSpace.current.used = true;
      gestureScale.current = 1;
    };
    const gestureChange = (event: Event) => {
      const previous = gestureScale.current;
      if (previous === null) return;
      event.preventDefault();
      const { scale: next, clientX, clientY } = event as Event & {
        scale: number; clientX?: number; clientY?: number;
      };
      if (!Number.isFinite(next) || next <= 0) return;
      gestureScale.current = next;
      if (!scale || captured.current || next === previous) return;
      if (heldSpace.current) heldSpace.current.used = true;
      zoomFrom(next / previous, node.getBoundingClientRect(), clientX, clientY);
    };
    const gestureEnd = (event: Event) => {
      if (gestureScale.current === null) return;
      event.preventDefault();
      gestureScale.current = null;
    };
    node.addEventListener('wheel', wheel, { passive: false });
    node.addEventListener('gesturestart', gestureStart, { passive: false });
    node.addEventListener('gesturechange', gestureChange, { passive: false });
    node.addEventListener('gestureend', gestureEnd, { passive: false });
    return () => {
      node.removeEventListener('wheel', wheel);
      node.removeEventListener('gesturestart', gestureStart);
      node.removeEventListener('gesturechange', gestureChange);
      node.removeEventListener('gestureend', gestureEnd);
    };
  }, [heldSpace, scale, update, wheelMode]);

  function changeEditor(change: (old: EditorState, context: EditContext) => EditorState) {
    updateEditor((old, context) => {
      const next = change(old, context);
      if (old.polygons === next.polygons || !image) return next;
      const allowed = preservesSessionGeometry(image, old, next);
      setPolygonWarning(allowed ? null : { key: 'geometrySessionLimit' });
      return allowed ? next : old;
    });
  }

  function boundedPoint(x: number, y: number): Point {
    return {
      x: Math.max(0, Math.min(image!.width, Math.round(x))),
      y: Math.max(0, Math.min(image!.height, Math.round(y))),
    };
  }

  function vertexInView(point: Point) {
    if (!image || !renderedScale) return false;
    const x = size.width / 2 + view.x * scale + (point.x - image.width / 2) * renderedScale;
    const y = size.height / 2 + view.y * scale + (point.y - image.height / 2) * renderedScale;
    return x >= vertexFocusInset && x <= size.width - vertexFocusInset
      && y >= vertexFocusInset && y <= size.height - vertexFocusInset;
  }

  function sourcePoint(clientX: number, clientY: number, rect: DOMRectReadOnly): Point {
    return {
      x: (clientX - rect.left) * image!.width / rect.width,
      y: (clientY - rect.top) * image!.height / rect.height,
    };
  }

  function insideImage({ x, y }: Point) {
    return !!image && x >= 0 && x < image.width && y >= 0 && y < image.height;
  }

  function pixelPoint({ x, y }: Point): Point {
    return { x: Math.max(0, Math.min(image!.width - 1, Math.floor(x))),
      y: Math.max(0, Math.min(image!.height - 1, Math.floor(y))) };
  }

  function revealPixel(point: Point) {
    const x = size.width / 2 + view.x * scale + (point.x + .5 - image!.width / 2) * renderedScale;
    const y = size.height / 2 + view.y * scale + (point.y + .5 - image!.height / 2) * renderedScale;
    const dx = Math.max(8, Math.min(size.width - 8, x)) - x;
    const dy = Math.max(8, Math.min(size.height - 8, y)) - y;
    if (dx || dy) update(old => pan(old, dx, dy, scale));
  }

  function draggedPoint(point: Point, vertex: Extract<Drag, { kind: 'vertex' }>) {
    return boundedPoint(point.x - vertex.offsetX, point.y - vertex.offsetY);
  }

  function interruptGeometry() {
    const pointer = captured.current?.pointer;
    if (pointer === undefined) return;
    stopPointer(pointer);
    const node = viewport.current;
    if (node?.hasPointerCapture(pointer)) node.releasePointerCapture(pointer);
  }

  function geometryPoint(event: PointerEvent<HTMLDivElement>) {
    const start = captured.current;
    if (start?.pointer !== event.pointerId) return;
    const rect = imageNode.current!.getBoundingClientRect();
    if (start.rect.x !== rect.x || start.rect.y !== rect.y
      || start.rect.width !== rect.width || start.rect.height !== rect.height) {
      interruptGeometry();
      return;
    }
    return sourcePoint(event.clientX, event.clientY, start.rect);
  }

  function addPoint(point: Point) {
    setPolygonWarning(null);
    changeEditor(old => old.draft ? { ...old, draft: [...old.draft, point] } : old);
  }

  function begin() {
    tools.cancel();
    if (split) stopSplit();
    setPolygonWarning(null);
    setCursor(boundedPoint(image!.width / 2, image!.height / 2));
    changeEditor(old => ({ ...old, draft: [], overlay: true }));
    viewport.current?.focus({ preventScroll: true });
  }

  function cancel() {
    setPolygonWarning(null);
    setCursor(null);
    changeEditor(old => ({ ...old, draft: null }));
    viewport.current?.focus({ preventScroll: true });
  }

  function validPolygon(pixels: number | null): pixels is number {
    if (pixels !== null) return true;
    setPolygonWarning({ key: 'polygonError' });
    return false;
  }

  function commit() {
    if (!draft || !image || editor.nextId >= Number.MAX_SAFE_INTEGER) return;
    const pixels = measurePolygon(draft, image.width, image.height);
    if (!validPolygon(pixels)) return;
    setCursor(null);
    changeEditor(old => appendPolygon(old, draft, pixels));
    viewport.current?.focus({ preventScroll: true });
  }

  function vertexEdit(polygon: Polygon, index: number, point: Point) {
    const points = polygon.points.map((old, i) => i === index ? point : old);
    return { id: polygon.id, points, pixels: measurePolygon(points, image!.width, image!.height) };
  }

  function applyVertex(polygon: Polygon, index: number, point: Point) {
    const original = polygon.points[index];
    if (original.x === point.x && original.y === point.y) return;
    const { points, pixels } = vertexEdit(polygon, index, point);
    if (!validPolygon(pixels)) return;
    changeEditor(old => editPolygons(old, old.polygons.map(item =>
      item.id === polygon.id ? { ...item, points, pixels } : item), polygon.id));
  }

  function start(event: PointerEvent<HTMLDivElement>) {
    if (!scale || (event.button !== 0 && event.button !== 1) || !event.isPrimary) return;
    const temporary = event.button === 1 || !!heldSpace.current;
    if (temporary) {
      event.preventDefault();
      if (heldSpace.current) heldSpace.current.used = true;
      if (drag.current || tools.gesture.current) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { kind: 'pan', pointer: event.pointerId, x: event.clientX, y: event.clientY,
        moved: false, outline: null, temporary: true };
      return;
    }
    if (drag.current || tools.gesture.current) return;
    activate();
    event.currentTarget.focus({ preventScroll: true });
    setPolygonWarning(null);
    const rect = imageNode.current!.getBoundingClientRect();
    if (split && !split.preview) {
      if (canUseSplit()) {
        const point = sourcePoint(event.clientX, event.clientY, rect);
        if (insideImage(point)) {
          captured.current = { pointer: event.pointerId, rect };
          drag.current = { kind: 'split', pointer: event.pointerId, x: event.clientX, y: event.clientY,
            seed: pixelPoint(point) };
          event.currentTarget.setPointerCapture(event.pointerId);
        }
      }
      return;
    }
    if (tools.tool && canUseMaskTools) {
      const point = sourcePoint(event.clientX, event.clientY, rect);
      if (insideImage(point)
        && tools.start(event.pointerId, point, pixelPoint(point))) {
        captured.current = { pointer: event.pointerId, rect };
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      return;
    }
    const target = event.target as Element;
    const vertex = editingEnabled ? target.getAttribute('data-vertex') : null;
    const outline = split ? null : target.getAttribute('data-outline');
    event.currentTarget.setPointerCapture(event.pointerId);
    if (selected && vertex !== null) {
      captured.current = { pointer: event.pointerId, rect };
      geometryActivity(true);
      const index = Number(vertex);
      const point = sourcePoint(event.clientX, event.clientY, rect);
      drag.current = { kind: 'vertex', pointer: event.pointerId, polygon: selected, index,
        offsetX: point.x - selected.points[index].x, offsetY: point.y - selected.points[index].y };
    } else {
      if (editingEnabled && draft) captured.current = { pointer: event.pointerId, rect };
      drag.current = { kind: 'pan', pointer: event.pointerId, x: event.clientX, y: event.clientY, moved: false,
        outline: outline === null ? null : Number(outline), temporary: false };
    }
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    if (tools.gesture.current?.pointer === event.pointerId) {
      const point = geometryPoint(event);
      if (point) tools.move(event.pointerId, point, pixelPoint(point));
      return;
    }
    const previous = drag.current;
    if (!scale || previous?.pointer !== event.pointerId || previous.kind === 'split') return;
    if (previous.kind === 'vertex') {
      const point = geometryPoint(event);
      if (point) setPreview(vertexEdit(previous.polygon, previous.index, draggedPoint(point, previous)));
      return;
    }
    const dx = event.clientX - previous.x;
    const dy = event.clientY - previous.y;
    if (!previous.moved && Math.hypot(dx, dy) <= 3) return;
    captured.current = null;
    drag.current = { ...previous, x: event.clientX, y: event.clientY, moved: true };
    update(old => pan(old, dx, dy, scale));
  }

  function end(event: PointerEvent<HTMLDivElement>) {
    if (tools.gesture.current?.pointer === event.pointerId) {
      const point = geometryPoint(event);
      captured.current = null;
      if (point) tools.end(event.pointerId, point, pixelPoint(point));
      return;
    }
    const previous = drag.current;
    if (previous?.pointer !== event.pointerId) return;
    const point = geometryPoint(event);
    captured.current = null;
    if (drag.current !== previous) return;
    drag.current = null;
    setPreview(null);
    if (previous.kind === 'split') {
      if (point && insideImage(point) && Math.hypot(event.clientX - previous.x, event.clientY - previous.y) <= 3) {
        placeSplitSeed(previous.seed);
      }
      return;
    }
    if (previous.kind === 'vertex') {
      geometryActivity(false);
      if (point) applyVertex(previous.polygon, previous.index, draggedPoint(point, previous));
      return;
    }
    if (previous.temporary || previous.moved || Math.hypot(event.clientX - previous.x, event.clientY - previous.y) > 3) return;
    if (!editingEnabled) return;
    if (previous.outline !== null) changeEditor(old => ({ ...old, selected: previous.outline }));
    else if (draft && point) {
      const { x, y } = point;
      const tolerance = 0.5 / renderedScale;
      if (x < -tolerance || y < -tolerance || x > image!.width + tolerance || y > image!.height + tolerance) return;
      const vertex = boundedPoint(x, y);
      setCursor(vertex);
      addPoint(vertex);
    }
  }

  function abortPointer(event: PointerEvent<HTMLDivElement>) {
    stopPointer(event.pointerId);
  }

  function stopPointer(pointer: number) {
    if (captured.current?.pointer === pointer) captured.current = null;
    if (tools.gesture.current?.pointer === pointer) tools.abortGesture();
    if (drag.current?.pointer !== pointer) return;
    if (drag.current.kind === 'vertex') geometryActivity(false);
    drag.current = null;
    setPreview(null);
  }

  function zoom(factor: number) {
    if (!scale) return;
    interruptGeometry();
    activate();
    update(old => zoomAt(old, factor, 0, 0, scale));
  }

  function reset() {
    interruptGeometry();
    activate();
    update(() => FIT);
  }

  function keydown(event: KeyboardEvent<HTMLDivElement>) {
    if (hasOpenPopover()) {
      spaceEdit.current = false;
      return;
    }
    if (!scale || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Delete') {
      const selected = editor.selected;
      if (event.target !== event.currentTarget || document.activeElement !== event.currentTarget
        || event.defaultPrevented || event.shiftKey || event.repeat || !editingEnabled || fileBusy
        || draft || split || tools.tool || drag.current || tools.gesture.current || heldSpace.current
        || !editor.overlay || selected === null || hidden.has(selected)) return;
      event.preventDefault();
      changeEditor(old => removeAnnotation(old, selected));
      return;
    }
    if (isSpace(event)) {
      // Defer the keyboard edit until release, when we know whether Space panned.
      if (!event.repeat) spaceEdit.current = editingEnabled && !drag.current && !tools.gesture.current;
      event.preventDefault();
      return;
    }
    const delta = arrows[event.key];
    const step = event.shiftKey ? 10 : 1;
    if (split && event.key === 'Escape') stopSplit();
    else if (split?.preview && event.key === 'Enter') commitSplit();
    else if (split && !split.preview && delta) {
      if (canUseSplit()) {
        const point = pixelPoint({ x: split.cursor.x + delta[0] * step, y: split.cursor.y + delta[1] * step });
        setSplitMode({ ...split, cursor: point });
        revealPixel(point);
      }
    } else if (captured.current && event.key === 'Escape') interruptGeometry();
    else if (canUseMaskTools && event.key === 'Escape' && (tools.tool || tools.canSuggest)) tools.cancel();
    else if (canUseMaskTools && tools.tool && tools.cursor && delta) {
      if (!tools.gesture.current) {
        const point = pixelPoint({ x: tools.cursor.x + delta[0] * step, y: tools.cursor.y + delta[1] * step });
        tools.setCursor(point);
        revealPixel(point);
      }
    } else if (editingEnabled && draft && event.key === 'Enter') commit();
    else if (editingEnabled && draft && event.key === 'Escape') cancel();
    else if (editingEnabled && draft && event.key === 'Backspace') {
      setPolygonWarning(null);
      changeEditor(old => old.draft ? { ...old, draft: old.draft.slice(0, -1) } : old);
    } else if (editingEnabled && draft && delta) {
      const point = cursor ?? draft.at(-1) ?? boundedPoint(image!.width / 2, image!.height / 2);
      setCursor(boundedPoint(point.x + delta[0] * step, point.y + delta[1] * step));
    } else if (delta) {
      activate();
      update(old => pan(old, delta[0] * 24, delta[1] * 24, scale));
    } else if (event.key === '+' || event.key === '=') zoom(1.25);
    else if (event.key === '-') zoom(0.8);
    else if (event.key === '0') reset();
    else return;
    event.preventDefault();
  }

  function keyup(event: KeyboardEvent<HTMLDivElement>) {
    if (!isSpace(event)) return;
    const edit = spaceEdit.current;
    spaceEdit.current = false;
    if (!editingEnabled || !edit || hasOpenPopover() || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    if (split) placeSplitSeed(split.cursor);
    else if (canUseMaskTools && tools.tool && tools.cursor) tools.applyCursor(tools.cursor);
    else if (draft) addPoint(cursor ?? draft.at(-1) ?? boundedPoint(image!.width / 2, image!.height / 2));
  }

  function history(redo: boolean) {
    if (!editingEnabled || tools.gesture.current || drag.current?.kind === 'split') return;
    setPolygonWarning(null);
    changeEditor(old => stepHistory(old, redo));
  }

  function historyKey(event: KeyboardEvent<HTMLElement>) {
    if (!editingEnabled || hasOpenPopover() || (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) || drag.current || tools.gesture.current || draft || event.altKey
      || (!event.ctrlKey && !event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    event.preventDefault();
    history(key === 'y' || event.shiftKey);
  }

  const label = `${t.field} ${id}`;
  const splitHelpId = `split-help-${id}`;
  const splitDescription = split?.preview ? t.splitKeysPreview : t.splitKeys;
  const splitParts = split?.preview?.parts;
  const splitFormat = splitParts && new Intl.NumberFormat(lang);
  const splitStatus = splitParts && splitFormat
    ? t.splitCounts(splitFormat.format(splitParts[0].pixelCount), splitFormat.format(splitParts[1].pixelCount))
    : split?.first ? t.splitSecond : t.splitFirst;
  const splitError = split?.error && { seed: t.splitSeed, disconnected: t.splitDisconnected, limit: t.pairLimit }[split.error];
  const previewWarning = !lab && image?.bitDepth === 16 ? `preview-warning-${id}` : undefined;
  const descriptions = [
    previewWarning,
    split && splitHelpId,
    tools.tool && tools.tool !== 'addPixel' && tools.tool !== 'removePixel' && `mask-help-${id}`,
  ].filter(Boolean).join(' ');
  const identification = <span className="pane-identity-content" ref={identity}>
    {(!image || duplicateName || truncated) && <span className="pane-badge" aria-hidden="true">{id}</span>}
    {image && <span className="filename" title={image.file.name}><span ref={nameText}>{image.file.name}</span></span>}
  </span>;

  return (
    <section className="pane" aria-labelledby={`pane-${id}`} data-active={active} onClick={activate} onKeyDown={event => {
      if (split && event.key === 'Escape' && !event.defaultPrevented && !hasOpenPopover()) {
        event.preventDefault();
        stopSplit();
      } else historyKey(event);
    }}>
      <div className="pane-head">
        <h2 id={`pane-${id}`} className="sr-only">{label}</h2>
        {!lab && (compare
          ? <button type="button" className="pane-identity" aria-label={label} aria-description={image?.file.name}
              aria-pressed={active}>{identification}</button>
          : <div className="pane-identity">{identification}</div>)}
        {image && !lab && <>
          <div className="pane-files" role="group" aria-label={t.session} onClick={event => event.stopPropagation()}>
            <IconButton icon="replace" label={t.replace} onClick={open} />
            <IconButton icon="save" label={t.saveSession} disabled={fileBusy} onClick={save} />
            <IconButton icon="load" label={t.loadSession} disabled={fileBusy} onClick={load} />
            {recovery}
          </div>
        </>}
      </div>
      {image && rail && createPortal(
        <div className="polygon-tools" data-field={id}>
          <IconButton icon="polygon" label={t.newPolygon} aria-pressed={!!draft}
            disabled={!!draft || editor.nextId >= Number.MAX_SAFE_INTEGER} onClick={begin} />
          <IconButton icon="undo" label={t.undo} disabled={!!draft || !!tools.stroke || !editor.past.length}
            onClick={() => history(false)} />
          <IconButton icon="redo" label={t.redo} disabled={!!draft || !!tools.stroke || !editor.future.length}
            onClick={() => history(true)} />
          <IconButton icon="overlay" label={t.overlay} disabled={!!draft} aria-pressed={editor.overlay}
            onClick={() => changeEditor(old => ({ ...old, overlay: !old.overlay }))} />
          {!lab && <IconButton icon="suggest" label={t.suggestTools} aria-expanded={suggestionsOpen && inspectorVisible} aria-controls={`suggest-${id}`}
            disabled={suggestionDisabled || !!draft || !!split || !supportsMasks}
            onClick={() => {
              if (suggestionsOpen && inspectorVisible) {
                tools.cancel();
                setSuggestionsOpen(false);
              } else {
                revealInspector();
                setSuggestionsOpen(true);
              }
            }} />}
          <div className="draft-actions">{draft && <>
            <IconButton icon="commit" label={t.commit} onClick={commit} />
            <IconButton icon="cancel" label={t.cancel} onClick={cancel} />
          </>}</div>
        </div>, rail)}
      <div className="viewport" ref={viewport} data-loaded={!!image} data-before-after={beforeAfter || undefined} style={comparisonStyle}
        data-drawing={editingEnabled && (!!draft || (!!split && !split.preview) || (canUseMaskTools && !!tools.tool))}
        tabIndex={image ? 0 : undefined}
        role={image ? 'group' : undefined}
        aria-label={image ? `${t.field} ${id} · ${t.keyboard}` : undefined}
        aria-describedby={descriptions || undefined}
        aria-description={draft ? t.drawing : tools.tool ? (tools.tool === 'addPixel' || tools.tool === 'removePixel' ? t.brushKeys : t.promptKeys) : undefined}
        onKeyDown={keydown} onKeyUp={keyup}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) spaceEdit.current = false; }}
        onClick={scale ? event => event.stopPropagation() : undefined}
        onAuxClick={event => { if (scale && event.button === 1) event.preventDefault(); }}
        onPointerDown={start} onPointerMove={move}
        onPointerUp={end} onPointerCancel={abortPointer} onLostPointerCapture={abortPointer}>
        {image ? (
          <>
            {beforeAfter && <div className="preview-original" aria-hidden="true">
              {tiles.enabled ? <canvas className="preview-tiles" ref={tiles.original} />
                : <img draggable={false} src={image.url} alt="" style={imageStyle} />}
            </div>}
            <div className="preview-adjusted">
              <img ref={imageNode} draggable={false} src={image.url} alt={image.file.name}
                style={{ ...imageStyle, filter: hideSource ? undefined : contrast, opacity: hideSource ? 0 : undefined }} />
              {display.denoise && <canvas ref={noiseLayer} className="preview-denoise" aria-hidden="true"
                hidden={tiles.enabled}
                style={{ ...imageStyle, filter: contrast, visibility: denoised && !filtered ? undefined : 'hidden' }} />}
              {filtering && <canvas ref={frequency.layer} className="preview-frequency" aria-hidden="true"
                hidden={tiles.enabled}
                style={{ ...imageStyle, filter: contrast, visibility: filtered ? undefined : 'hidden' }} />}
              {tiles.enabled && <canvas className="preview-tiles" ref={tiles.adjusted} aria-hidden="true"
                style={{ filter: contrast }} />}
            </div>
            {beforeAfter && divider > 0 && divider < 100 && <div className="preview-divider" aria-hidden="true" />}
            {renderedScale > 0 && imageStyle && <MaskOverlay image={image} style={imageStyle}
              scale={renderedScale} editor={editor} hidden={hidden} tools={tools} highlighted={highlighted}
              labProposal={lab ? labProposal : undefined}
              opacity={maskOpacity} overlap={pair?.overlap} split={split} />}
            {editor.overlay && renderedScale > 0 && <svg className="polygon-overlay" style={imageStyle} data-editable={editingEnabled}
              role="group" aria-label={t.polygons} aria-hidden={!selected || !!draft}
              viewBox={`0 0 ${image.width} ${image.height}`} preserveAspectRatio="none">
              {polygons.map(polygon => <g key={polygon.id}
                aria-hidden="true"
                data-selected={polygon === selected && !draft} data-excluded={polygon.excluded}
                data-statistics-highlight={highlighted?.has(polygon.id) || undefined}
                data-invalid={preview?.id === polygon.id && preview.pixels === null}>
                <polygon className="polygon-line" points={pointString(preview?.id === polygon.id ? preview.points : polygon.points)} />
                {outlineSelectionEnabled && !draft && <polygon className="polygon-hit" data-outline={polygon.id} points={pointString(polygon.points)} />}
              </g>)}
              {selected && !draft && !tools.tool && (preview?.points ?? selected.points).map((point, index) => {
                const inView = vertexInView(point);
                return <circle key={index} className="vertex" data-vertex={index}
                  cx={point.x} cy={point.y} r={vertexRadius / renderedScale}
                  role="button" tabIndex={editingEnabled && inView ? 0 : -1} aria-hidden={!editingEnabled || !inView || undefined}
                  aria-label={`${t.vertex} ${index + 1}`}
                  aria-description={t.vertexKeys} onKeyDown={event => {
                    const delta = arrows[event.key];
                    if (!delta || hasOpenPopover() || event.ctrlKey || event.metaKey || event.altKey) return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (!editingEnabled || !inView || drag.current) return;
                    const step = event.shiftKey ? 10 : 1;
                    const next = boundedPoint(point.x + delta[0] * step, point.y + delta[1] * step);
                    if (vertexInView(next)) applyVertex(selected, index, next);
                  }} />;
              })}
              {draft && <g className="polygon-draft" aria-hidden="true">
                <polyline points={pointString(draft)} />
                {draft.map(({ x, y }, index) => <circle key={index} cx={x} cy={y} r={3 / renderedScale} />)}
                {cursor && <circle className="draw-cursor" cx={cursor.x} cy={cursor.y} r={6 / renderedScale} />}
              </g>}
            </svg>}
          </>
        ) : (
          <div className="empty">
            <strong>{t.empty}</strong>
            <p>PNG, JPEG, TIFF</p>
            <button className={active ? 'primary' : 'secondary'} onClick={event => { event.stopPropagation(); open(); }}>{t.open}</button>
          </div>
        )}
      </div>
      <div className="pane-foot">
        {image && <>
          {!lab && <div className="pane-info" onClick={event => event.stopPropagation()}>
            <IconButton icon="info" label={t.imageInfo} aria-describedby={previewWarning} popoverTarget={`image-info-${id}`} />
            {previewWarning && <span className="preview-depth" title={t.preview16} aria-hidden="true">16 → 8 bit</span>}
            <div id={`image-info-${id}`} className="control-popover" popover="auto" role="group" aria-label={t.imageInfo}>
              {previewWarning && <p id={previewWarning} className="preview-warning">{t.preview16}</p>}
              <dl className="image-details">
                <div><dt>{t.file}</dt><dd>{image.file.name}</dd></div>
                <div><dt>{t.dimensions}</dt><dd>{image.width} × {image.height} px</dd></div>
                <div><dt>{t.depth}</dt><dd>{image.bitDepth} bit</dd></div>
                <div><dt>{t.bytes}</dt><dd>{new Intl.NumberFormat(lang).format(image.file.size)} B</dd></div>
                {(tiles.enabled || tiles.failed) && <div><dt>{t.previewMode}</dt>
                  <dd>{tiles.enabled ? t.tiledPreview : t.previewFallback}</dd></div>}
              </dl>
            </div>
            <IconButton icon="adjustments" label={t.displayAdjustments} popoverTarget={`display-adjustments-${id}`}
              aria-busy={frequency.status === 'pending'}
              data-adjusted={!!contrast || display.denoise || filtering || beforeAfter} />
            <div id={`display-adjustments-${id}`} className="control-popover display-adjustments"
              popover="auto" role="group" aria-label={t.displayAdjustments}>
              <label className="display-range">
                {t.contrast}
                <input type="range" min={50} max={150} step={10} value={display.contrast} aria-valuetext={`${display.contrast}%`}
                  onChange={event => setDisplay({ ...display, contrast: event.currentTarget.valueAsNumber })} />
                <span aria-hidden="true">{display.contrast}%</span>
              </label>
              <div className="display-row">
                <label className="display-toggle">
                  <input type="checkbox" checked={display.denoise}
                    onChange={event => setDisplay({ ...display, denoise: event.currentTarget.checked })} />
                  {t.denoise}
                </label>
                <button type="button" onClick={() => setDisplay(ORIGINAL_DISPLAY)}>{t.resetDisplay}</button>
              </div>
              {noiseStatus === 'error' && <span role="status" className="error">{t.denoiseFailed}</span>}
              <label className="display-row display-frequency">
                {t.frequency}
                <select disabled={!frequencySupported} value={display.frequency}
                  onChange={event => setDisplay({ ...display, frequency: event.currentTarget.value as DisplayAdjustments['frequency'] })}>
                  <option value="off">{t.frequencyOff}</option>
                  <option value="low">{t.lowPass}</option>
                  <option value="high">{t.highPass}</option>
                </select>
              </label>
              {!frequencySupported && <span>{t.frequencyLimit(MAX_FREQUENCY_SIDE)}</span>}
              {filtering && <>
                <label className="display-cutoff">
                  {t.cutoff} ({t.cutoffUnit})
                  <span aria-hidden="true">{display.cutoff.toFixed(2)}</span>
                  <input type="range" min={0.01} max={0.5} step={0.01} value={display.cutoff}
                    aria-valuetext={`${display.cutoff.toFixed(2)} ${t.cutoffUnit}`}
                    onChange={event => setDisplay({ ...display, cutoff: event.currentTarget.valueAsNumber })} />
                </label>
                {display.frequency === 'high' && <span>{t.highOffset}</span>}
                {frequencyError && <span className="error">{t.frequencyFailed}</span>}
              </>}
              <label className="display-toggle">
                <input type="checkbox" checked={beforeAfter}
                  onChange={event => setDisplay({ ...display, beforeAfter: event.currentTarget.checked })} />
                {t.beforeAfter}
              </label>
              {beforeAfter && <label className="display-range">
                {t.previewDivider}
                <input type="range" min={0} max={100} step={1} value={divider} aria-valuetext={t.previewDividerValue(divider)}
                  onChange={event => setDisplay({ ...display, divider: event.currentTarget.valueAsNumber })} />
                <span aria-hidden="true">{divider}%</span>
              </label>}
            </div>
          </div>}
          <div className="view-tools">
            <IconButton icon="minus" label={t.zoomOut} onClick={() => zoom(0.8)} />
            <span className="zoom-value">{Math.round(view.zoom * 100)}%</span>
            <IconButton icon="plus" label={t.zoomIn} onClick={() => zoom(1.25)} />
            <button onClick={reset}>{t.fit}</button>
          </div>
        </>}
      </div>
      <div className="pane-details" ref={details} tabIndex={polygonWarning || pending || error != null || notice || recoveryError || frequencyError ? 0 : undefined}>
        {frequency.status === 'pending' && <div className="pane-message" role="status">{t.frequencyBusy}</div>}
        {frequencyError && <div className="pane-message error" role="alert">{t.frequencyFailed}</div>}
        {recoveryError && <div className="pane-message error" role="alert">{recoveryError}</div>}
        {polygonWarning && <p className="editor-error error" role="alert">{t[polygonWarning.key]}</p>}
        {pending && <div className="pane-message" role="status">{t.loading}</div>}
        {error != null && <div className="pane-message error" role="alert">{previewErrorText(error, t)}</div>}
        {notice && <div className={`pane-message${notice.error ? ' error' : ''}`}
          role={notice.error ? 'alert' : 'status'}>{t[notice.key]}</div>}
        {image && editor.nextId >= Number.MAX_SAFE_INTEGER && <p className="editor-error error">{t.polygonIdLimit}</p>}
      </div>
      {image && inspector && createPortal(
        <div className="pane-inspection" data-field={id}>
          <MaskControls id={id} t={t} tools={tools} disabled={suggestionDisabled || !!draft} splitActive={!!split}
            morphologyEnabled={morphologyEnabled} morph={morph}
            expanded={suggestionsOpen} supportsMasks={supportsMasks}
            opacity={maskOpacity} onOpacityChange={setMaskOpacity}
            focusImage={() => viewport.current?.focus({ preventScroll: true })} />
          {tools.selected && editor.overlay && <div className="editor-tools" role="group" aria-label={t.splitMask}>
            {split ? <>
              <p className="drawing-help" role="status">{splitStatus}</p>
              <p className="drawing-help" id={splitHelpId}>{splitDescription}</p>
              {!split.preview && <span className="sr-only" role="status">x {split.cursor.x}, y {split.cursor.y}</span>}
              {splitError && <p className="drawing-help error" role="alert">{splitError}</p>}
              {split.preview && <button type="button" disabled={!splitFits} onClick={commitSplit}>{t.splitApply}</button>}
              <button type="button" onClick={stopSplit}>{t.splitCancel}</button>
            </> : <button type="button" disabled={!splitFits} onClick={startSplit}>{t.splitMask}</button>}
            {splitEnabled && !splitFits && <p className="drawing-help" role="status">{t.geometrySessionLimit}</p>}
          </div>}
          {tools.selected && maskOptions.length > 0 && <MaskPairControls t={t} lang={lang} selected={tools.selected}
            options={maskOptions} other={otherMask} choose={setOtherMaskId} enabled={pairEnabled}
            pair={pair} limit={pairEnabled && pairPreview === 'limit'} preview={previewPair} apply={applyPair} />}
          {supportsMasks && <MaskScoreReview id={id} t={t} editor={editor}
            disabled={!canUseMaskTools || !!draft || geometryEditing || !!split}
            threshold={maskScoreThreshold} setThreshold={setMaskScoreThreshold}
            select={selected => changeEditor(old => old.selected === selected ? old : { ...old, selected })} />}
          <PolygonMeasurements id={id} t={t} lang={lang} editor={editor}
            polygons={visiblePolygons} width={image.width} height={image.height} change={changeEditor}
            inspectorEdit={{ scope: suggestionScope, disabled: inspectorEditDisabled, current: canEditFromInspector }}
            scaleImage={<ScaleImageExport key={`${suggestionScope}:${editor.calibration}`} field={id} lang={lang}
              image={image} source={imageNode} calibration={editor.calibration}
              disabled={inspectorEditDisabled} current={currentSuggestion} />}
            scaleBar={<ScaleBarCalibration id={id} t={t} lang={lang} image={image} source={imageNode}
              editor={editor} scope={suggestionScope} disabled={inspectorEditDisabled} current={canEditFromInspector}
              apply={(expected, scale) => changeEditor((old, context) =>
                old === expected && !context.geometryEditing && canEditFromInspector()
                  ? { ...old, calibration: String(scale) } : old)} />}
            statistics={{ open: statisticsOpen, toggle: () => setStatisticsOpen(open => !open),
              distribution, setWeighting, activeBin, setBin, canHighlight, highlighted }}
            hidden={hidden} toggleVisibility={annotation => {
              if (annotation === editor.selected) interruptGeometry();
              toggleVisibility(annotation);
            }} />
        </div>, inspector)}
    </section>
  );
}
