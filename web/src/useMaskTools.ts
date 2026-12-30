import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { editMaskSegment, type EditableMask } from './editableMask';
import { applyMaskMorphology, type MaskMorphology } from './maskMorphology';
import type { BinaryMask } from './maskWire';
import { editPolygons, type EditorState, type MaskAnnotation, type Point } from './polygon';
import { PreviewError, type Preview } from './preview';
import { canAcceptMask } from './session';
import { MAX_POINTS, requestSuggestions, type Box, type Model, type PromptPoint } from './suggest';

export type MaskTool = 'positive' | 'negative' | 'box' | 'addPixel' | 'removePixel';
type Brush = { target: MaskAnnotation; mask: EditableMask; value: 0 | 1 };
type Gesture = { pointer: number; start: Point; last: Point; tool: MaskTool; brush?: Brush };
type Feedback = 'sending' | 'unavailable' | 'busy' | 'invalid' | 'failed' | 'pointLimit';

function boxFrom(a: Point, b: Point): Box {
  return [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x) + 1, Math.max(a.y, b.y) + 1];
}

export function useMaskTools({ image, token, scope, current, editor, hidden, change, strokeActivity }: {
  image?: Preview;
  token: string | null;
  scope: string;
  current: () => boolean;
  editor: EditorState;
  hidden: ReadonlySet<number>;
  change: (update: (editor: EditorState) => EditorState) => void;
  strokeActivity: (active: boolean) => void;
}) {
  const [tool, setTool] = useState<MaskTool | null>(null);
  const [model, setModel] = useState<Model>('sam');
  const [points, setPoints] = useState<PromptPoint[]>([]);
  const [box, setBox] = useState<Box | null>(null);
  const [anchor, setAnchor] = useState<Point | null>(null);
  const [rubberBand, setRubberBand] = useState<Box | null>(null);
  const [cursor, setCursor] = useState<Point | null>(null);
  const [candidates, setCandidates] = useState<BinaryMask[]>([]);
  const [candidate, selectCandidate] = useState(0);
  const [acceptedIds, setAcceptedIds] = useState<Record<number, number>>({});
  const accepted = Object.entries(acceptedIds).flatMap(([index, id]) =>
    editor.polygons.some(item => item.id === id) ? [Number(index)] : []);
  const [show, setShow] = useState(true);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [stroke, setStroke] = useState<Brush | null>(null);
  const [gestureActive, setGestureActive] = useState(false);
  const request = useRef<AbortController | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const selected = editor.polygons.find((item): item is MaskAnnotation =>
    item.id === editor.selected && !hidden.has(item.id) && 'mask' in item);

  const { polygons, nextId } = editor;
  const hasCandidates = candidates.length > 0;
  const acceptanceFits = useMemo(() => hasCandidates && !!image && canAcceptMask(image, { polygons, nextId }),
    [hasCandidates, image, polygons, nextId]);
  const boxInProgress = Boolean(anchor || rubberBand);
  const canSuggest = !boxInProgress && Boolean(points.length || box);
  const canMorph = Boolean(selected && image && !editor.draft && !gestureActive
    && !boxInProgress && feedback !== 'sending');

  function invalidate() {
    request.current?.abort();
    request.current = null;
    setCandidates([]);
    setAcceptedIds({});
    selectCandidate(0);
    setFeedback(null);
  }

  function abortGesture() {
    if (gesture.current?.brush) strokeActivity(false);
    gesture.current = null;
    setGestureActive(false);
    setRubberBand(null);
    setStroke(null);
  }

  function cancel() {
    invalidate();
    abortGesture();
    setTool(null);
    setPoints([]);
    setBox(null);
    setCursor(null);
    setAnchor(null);
  }

  useLayoutEffect(() => {
    cancel();
    return () => {
      request.current?.abort();
      request.current = null;
      if (gesture.current?.brush) strokeActivity(false);
      gesture.current = null;
    };
  }, [scope]);

  useLayoutEffect(() => {
    if ((tool === 'addPixel' || tool === 'removePixel') && !selected) cancel();
  }, [selected, tool]);

  function chooseTool(next: MaskTool | null) {
    abortGesture();
    setAnchor(null);
    if (next === 'addPixel' || next === 'removePixel') {
      invalidate();
      setPoints([]);
      setBox(null);
    }
    setTool(next);
    if (next && !cursor && image) setCursor({ x: Math.floor(image.width / 2), y: Math.floor(image.height / 2) });
  }

  function chooseModel(next: Model) {
    invalidate();
    setModel(next);
    if (tool === 'addPixel' || tool === 'removePixel') chooseTool(null);
  }

  function addPoint(point: Point, label: 0 | 1) {
    if (points.length === MAX_POINTS) {
      setFeedback('pointLimit');
      return;
    }
    invalidate();
    setPoints([...points, [point.x, point.y, label]]);
  }

  function addBox(start: Point, end: Point) {
    invalidate();
    setBox(boxFrom(start, end));
    setAnchor(null);
  }

  async function suggest() {
    if (!image || !current() || request.current || gesture.current || !canSuggest) return;
    invalidate();
    const controller = new AbortController();
    request.current = controller;
    setFeedback('sending');
    try {
      const result = await requestSuggestions(image, token, { model, requestId: crypto.randomUUID(), points, box },
        controller.signal);
      if (request.current !== controller || !current()) return;
      setCandidates(result);
      setShow(true);
      setFeedback(null);
    } catch (error) {
      if (request.current !== controller || !current()) return;
      const status = error instanceof PreviewError ? error.status : 0;
      setFeedback(status === 503 ? 'unavailable' : status === 429 ? 'busy' : status === 422 ? 'invalid' : 'failed');
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  function accept() {
    const mask = candidates[candidate];
    if (!image || !mask || accepted.includes(candidate) || !current() || !acceptanceFits || boxInProgress || gesture.current) return;
    change(old => {
      if (old.draft || !canAcceptMask(image, old)) return old;
      const item = { id: old.nextId, excluded: false, mask, pixels: mask.pixelCount };
      return { ...editPolygons(old, [...old.polygons, item], item.id), nextId: old.nextId + 1, overlay: true };
    });
    setAcceptedIds({ ...acceptedIds, [candidate]: editor.nextId });
    setShow(false);
  }

  function newBrush(mode: MaskTool): Brush | undefined {
    if (!selected || (mode !== 'addPixel' && mode !== 'removePixel')) return;
    return { target: selected, mask: selected.mask,
      value: mode === 'addPixel' ? 1 : 0 };
  }

  function paint(brush: Brush, start: Point, end: Point) {
    const previous = brush.mask;
    brush.mask = editMaskSegment(previous, start, end, brush.value);
    return previous !== brush.mask;
  }

  function commitMask(target: MaskAnnotation, mask: EditableMask) {
    if (mask === target.mask || !current()) return;
    change(old => {
      if (old.draft || old.selected !== target.id || !old.polygons.includes(target)) return old;
      return editPolygons(old, old.polygons.map(item => item === target
        ? { ...target, mask, pixels: mask.pixelCount } : item));
    });
  }

  function morph(operation: MaskMorphology) {
    if (!selected || !canMorph || !current() || gesture.current || request.current) return;
    commitMask(selected, applyMaskMorphology(selected.mask, operation));
  }

  function start(pointer: number, position: Point, point: Point) {
    if (!tool || !current() || gesture.current) return false;
    const brush = newBrush(tool);
    gesture.current = { pointer, start: point, last: position, tool, brush };
    setGestureActive(true);
    setCursor(point);
    if (brush) {
      strokeActivity(true);
      paint(brush, position, position);
      setStroke(brush);
    }
    if (tool === 'box') {
      invalidate();
      setAnchor(null);
      setRubberBand(boxFrom(point, point));
    }
    return true;
  }

  function move(pointer: number, position: Point, point: Point) {
    const drawing = gesture.current;
    if (drawing?.pointer !== pointer) return false;
    if (drawing.last.x === position.x && drawing.last.y === position.y) return true;
    setCursor(point);
    if (drawing.brush && paint(drawing.brush, drawing.last, position)) {
      setStroke({ ...drawing.brush });
    }
    if (drawing.tool === 'box') setRubberBand(boxFrom(drawing.start, point));
    drawing.last = position;
    return true;
  }

  function end(pointer: number, position: Point, point: Point) {
    const drawing = gesture.current;
    if (drawing?.pointer !== pointer) return false;
    move(pointer, position, point);
    abortGesture();
    if (drawing.brush) commitMask(drawing.brush.target, drawing.brush.mask);
    else if (drawing.tool === 'box') addBox(drawing.start, point);
    else if (drawing.tool === 'positive' || drawing.tool === 'negative') {
      addPoint(drawing.start, drawing.tool === 'positive' ? 1 : 0);
    }
    return true;
  }

  function applyCursor(point: Point) {
    if (gesture.current || !current()) return;
    if (tool === 'positive' || tool === 'negative') addPoint(point, tool === 'positive' ? 1 : 0);
    else if (tool === 'box') {
      if (anchor) addBox(anchor, point);
      else {
        invalidate();
        setAnchor(point);
      }
    } else if (tool) {
      const brush = newBrush(tool);
      if (!brush) return;
      paint(brush, point, point);
      commitMask(brush.target, brush.mask);
    }
  }

  function pickCandidate(index: number) {
    selectCandidate(index);
    setShow(true);
  }

  return {
    tool, chooseTool, cancel, model, chooseModel, points, box: rubberBand ?? (anchor && cursor ? boxFrom(anchor, cursor) : box),
    cursor, setCursor, applyCursor, candidates, candidate, pickCandidate, accepted, show, setShow, feedback,
    suggest, accept, canSuggest, boxInProgress, acceptanceFits, selected, stroke, gesture, start, move, end, abortGesture,
    canMorph, morph,
  };
}
