import { isFlowDocumentContract } from "../../services/agsdl/contract";
import { Background,getViewportForBounds,Handle,MarkerType,Panel,Position,ReactFlow,ReactFlowProvider,useReactFlow,type Node,type NodeChange,type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Bot,Boxes,Braces,ChevronDown,ChevronRight,ChevronUp,CircleHelp,EyeOff,Info,Layers,List,LocateFixed,MessageSquare,MessageSquarePlus,Minus,Plus,RotateCcw,Send,Shuffle,Sparkles,Terminal,UserCheck,Zap } from "lucide-react";
import { useCallback,useEffect,useId,useMemo,useRef,useState,type ReactNode } from "react";
import { useElementSize } from "../../hooks/useElementSize";
import { blockDetails,type BlockDetail } from "../../services/agsdl/blockDetails";
import { object } from "../../services/agsdl/document";
import { expandCompositions,originalStepPath } from "../../services/agsdl/compositionExpansion";
import { groupNativeState,type NativeCardActivation } from "../../services/agsdl/executionView";
import { isFailureEdge,layoutViewer,routeViewerEdge,VIEWER_CARD_WIDTH,VIEWER_FRAME,viewerLayoutBounds,type ViewerEdge } from "../../services/agsdl/graphLayout";
import { graphBlockPerformer,graphBlockShape,graphConversationKey,graphDeliveryPolicy,graphNeighborhood,graphSourcePath,presentFocusedGraph,presentGraph } from "../../services/agsdl/graphPresentation";
import { groupTaskState,type TrackedTask } from "../../services/agsdl/taskTracking";
import type { ViewerCard,ViewerGraph } from "../../services/agsdl/viewer";
import "./graphPresentation.css";
import { useAgsdlTranslation } from "./useAgsdlTranslation";
import { WorkflowBlockOverlay } from "./WorkflowBlockOverlay";
import { WorkflowEdge,type GraphEdge } from "./WorkflowEdge";
import { WorkflowGraphPopup } from "./WorkflowGraphPopup";
import { WorkflowStatusBadge,type WorkflowOccurrenceBadge030 } from "./WorkflowStatusBadge";

type GraphNode = Node<{
  card: ViewerCard;
  title: string;
  kindLabel: string;
  active: boolean;
  inspected: boolean;
  next: boolean;
  subtitle: string;
  /** Who performs the step, shown as the block's heading above the action. */
  performer?: string;
  /** Lit or faded while another block of the same agent is hovered. */
  related?: "lit" | "faded";
  /** The step that receives the entry Message. */
  entry: boolean;
  select: (path: string) => void;
  focus: (path: string) => void;
  inspect: (path: string) => void;
  members?: string[];
  expand?: () => void;
  /** A composition step opens in place, showing its steps. */
  unfold?: () => void;
  changed: boolean;
  pending: boolean;
  task?: TrackedTask;
  native?: NativeCardActivation;
  showTaskStates?: boolean;
  openOnClick?: boolean;
  occurrences?: readonly WorkflowOccurrenceBadge030[];
  incoming: string[];
  outgoing: string[];
  details: BlockDetail[];
  attach?: () => void;
  openTask?: () => void;
  dismissSignal: number;
}, "workflow">;

function WorkflowNode({ data }: NodeProps<GraphNode>) {
  const { card } = data;
  const { t } = useAgsdlTranslation();
  const shape = data.members ? "card" : graphBlockShape(card);
  const relay = object(card.details.displayAnnotations).macroRole === "relay";
  const Icon = data.members ? Layers : relay ? Send : card.kind === "System" ? Boxes : card.kind === "approval" ? UserCheck : card.kind === "call" ? Terminal : card.kind === "compose" ? Layers : Bot;
  const warning = Boolean(card.issueCount) || card.unresolved || card.branches.some(branch => branch.reference.unresolved) || card.dependencies?.some(ref => ref.unresolved);
  const heading = data.performer ?? data.title;
  const subtitle = data.performer ? data.title : data.subtitle;
  // A join either waits for all of its members or keeps the first acceptable result.
  const joinMode = card.kind === "join" ? card.edition030 && card.details.quorum ? "quorum" : card.details.mode === "first" ? "first" : "all" : undefined;
  const joinLabel = joinMode === "quorum" ? t("agsdl.edition030.quorum") : joinMode ? t(`agsdl.viewer.${joinMode === "first" ? "joinFirst" : "joinAll"}`) : undefined;
  const joinHint = joinMode === "quorum" ? joinLabel : joinMode ? t(`agsdl.viewer.${joinMode === "first" ? "joinFirstHint" : "joinAllHint"}`) : undefined;
  const maxVisits = card.edition030 ? undefined : typeof card.details.maxVisits === "number" ? card.details.maxVisits : undefined;
  const maxVisitsLabel = maxVisits === undefined ? undefined : t("agsdl.graphHints.maxVisits", { count: maxVisits });
  const label = [data.entry ? t("agsdl.viewer.legendEntry") : "", data.next ? t("agsdl.authoring030.nextStep") : "", relay ? t("agsdl.graph030.relayStep") : data.kindLabel, heading !== data.kindLabel ? heading : "", subtitle,
    joinHint, maxVisitsLabel, warning ? t("agsdl.viewer.unresolved") : ""].filter(Boolean).join(" · ");
  const status = data.task || data.native || data.occurrences?.length ? <WorkflowStatusBadge task={data.task} native={data.native} occurrences={data.occurrences} /> : null;
  const completed = (data.task?.state === "completed" || data.native?.state === "completed")
    && (!data.task || data.task.state === "completed") && (!data.native || (data.native.state === "completed" && !data.native.partial));
  const capabilities = !card.edition030 && !data.members && (card.capabilities || maxVisits !== undefined) && <span className="agsdl-node-capabilities">
    {card.capabilities && card.capabilities.skills.length > 0 && <span title={`${t("agsdl.graphHints.skills")}: ${card.capabilities.skills.join(", ")}`} aria-label={`${t("agsdl.graphHints.skills")}: ${card.capabilities.skills.join(", ")}`}><Sparkles size={11} aria-hidden="true" /><span className="agsdl-node-skill-name">{card.capabilities.skills.at(-1)}</span></span>}
    {card.capabilities?.structuredResults && <span title={t("agsdl.graphHints.structured")} aria-label={t("agsdl.graphHints.structured")}><Braces size={12} aria-hidden="true" /></span>}
    {card.capabilities?.dynamicConfiguration && <span title={t("agsdl.graphHints.dynamic")} aria-label={t("agsdl.graphHints.dynamic")}><Shuffle size={12} aria-hidden="true" /></span>}
    {maxVisits !== undefined && <span title={maxVisitsLabel} aria-label={maxVisitsLabel}><RotateCcw size={11} aria-hidden="true" /><span className="agsdl-node-visit-value">{maxVisits}</span></span>}
    {card.capabilities?.externalEffects && <span title={t("agsdl.graphHints.external")} aria-label={t("agsdl.graphHints.external")}><Zap size={12} aria-hidden="true" /><span>{t("agsdl.graphHints.externalShort")}</span></span>}
  </span>;
  return (
    <>
      <Handle type="target" position={Position.Top} id="in" />
      {data.entry && <span className="agsdl-node-entry" aria-hidden="true">
        <svg width="12" height="30" viewBox="0 0 12 30"><circle cx="6" cy="6" r="4.5" /><path d="M6 10.5V24" /><path className="is-head" d="M2.5 23.5L6 30l3.5-6.5z" /></svg>
        <span>{t("agsdl.viewer.entry")}</span>
      </span>}
      <WorkflowBlockOverlay card={card} title={data.title} kindLabel={data.kindLabel} task={data.task} native={data.native} occurrences={data.occurrences}
        incoming={data.incoming} outgoing={data.outgoing} details={data.details} dismissSignal={data.dismissSignal} actions={[
          { label: data.members ? t("agsdl.graphInteraction.expand") : t("agsdl.viewer.componentDetails"), icon: data.members ? <Layers size={14} /> : <Info size={14} />, run: () => data.expand ? data.expand() : data.inspect(card.path) },
          ...(data.unfold ? [{ label: t("agsdl.graphInteraction.unfold"), icon: <ChevronDown size={14} />, run: data.unfold }] : []),
          ...(data.attach ? [{ label: t("agsdl.attachToChat"), icon: <MessageSquarePlus size={14} />, run: data.attach }] : []),
          ...(data.openTask ? [{ label: t("agsdl.graphInteraction.openTask"), icon: <MessageSquare size={14} />, run: data.openTask }] : []),
        ]}>
      <button
        type="button"
        className={`agsdl-graph-node is-${shape} nodrag nopan${data.active ? " is-selected" : ""}${data.inspected ? " is-inspected" : ""}${data.next ? " is-next" : ""}${data.related ? ` is-${data.related}` : ""}`}
        onClick={event => {
          event.stopPropagation();
          if (data.expand) data.expand();
          else if (data.unfold) data.unfold();
          else if (data.openOnClick) data.inspect(card.path);
          else data.select(data.active ? "" : card.path);
        }}
        onDoubleClick={event => { event.stopPropagation(); if (!data.members && !data.openOnClick) data.inspect(card.path); }}
        onMouseEnter={() => data.focus(card.path)} onMouseLeave={() => data.focus("")}
        onFocus={() => data.focus(card.path)} onBlur={() => data.focus("")}
        aria-pressed={data.members ? undefined : data.active}
        aria-expanded={data.members ? false : undefined}
        title={data.openOnClick ? t("agsdl.authoring030.openStep") : undefined}
        aria-label={data.task || data.native || data.occurrences?.length ? undefined : label}
        aria-keyshortcuts={card.edition030 ? "ArrowRight Shift+F10" : undefined}
        aria-description={card.edition030 ? t("agsdl.graph030.keyboardHint") : undefined}
      >
        {shape === "routing" ? <>
          {status}
          {joinMode && <span className={`agsdl-node-mode is-${joinMode}`} title={joinHint}>
            {joinLabel}
          </span>}
          <span className="agsdl-node-title">{data.title}</span>
          {capabilities}
        </> : <>
          <span className={`agsdl-node-tile${relay && !status ? " text-primary" : ""}`}>{status ?? <Icon size={shape === "execution" ? 15 : 14} aria-hidden="true" />}</span>
          <span className="agsdl-node-text">
            <span className="agsdl-node-title">{heading}</span>
            {subtitle && <span className="agsdl-node-subtitle">{subtitle}</span>}
            {data.showTaskStates && !completed && <WorkflowStatusBadge task={data.task} native={data.native} textOnly />}
            {capabilities}
          </span>
          {data.openOnClick && !data.members
            ? <span aria-hidden="true" className="flex shrink-0 flex-col items-end gap-1 self-end text-[11px] font-medium leading-4">
                {relay && !status && <span className="rounded bg-primary/35 px-1 text-xs leading-4 text-foreground">{t("agsdl.graph030.relayStep")}</span>}
                <span className="inline-flex items-center gap-0.5 text-foreground/90">
                  {t("agsdl.graph030.viewInstructions")} <ChevronRight size={12} />
                </span>
              </span>
            : (shape === "subprocess" || data.unfold) && <ChevronRight size={15} className="agsdl-node-chevron" aria-hidden="true" />}
          {data.members && <ChevronDown size={14} className="agsdl-node-chevron" aria-hidden="true" />}
        </>}
        {data.changed && <span className="agsdl-graph-change-dot" title={t("agsdl.designGraph.changed", { defaultValue: "Modified" })} />}
        {data.pending && <span className="agsdl-graph-pending" title={t("agsdl.designGraph.instructionsMissing", { defaultValue: "Instructions to complete" })}><CircleHelp size={12} aria-hidden="true" /></span>}
        {warning && <CircleHelp size={12} className="agsdl-node-warning" aria-hidden="true" />}
        {card.hiddenInOperate && <EyeOff size={11} className="absolute right-1.5 top-1.5 text-muted-foreground" role="img"
          aria-label={t("agsdl.library.hiddenAgent")}><title>{t("agsdl.library.hiddenAgent")}</title></EyeOff>}
        {/* Failures leave through the block's own edge, on the right. */}
        <Handle type="source" position={Position.Right} id="error" />
      </button>
      </WorkflowBlockOverlay>
      {data.showTaskStates && data.active && data.openTask && (
        <button type="button" className="nodrag nopan mx-auto mt-3 flex items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          onClick={event => { event.stopPropagation(); data.openTask?.(); }} aria-label={`${t("agsdl.graphInteraction.openTask")} · ${data.title}`}>
          <MessageSquare size={13} aria-hidden="true" />{t("agsdl.graphInteraction.openTask")}
        </button>
      )}
      <Handle type="source" position={Position.Bottom} id="out" />
    </>
  );
}
type FrameNode = Node<{ performer?: string; title: string; fold: () => void }, "frame" | "frameHeading">;
/** The border around the steps of an unfolded composition, drawn behind the connections. */
function CompositionFrame() {
  return <div className="agsdl-composition-frame" />;
}
/** The frame's heading sits above the connections and folds the composition back. */
function CompositionFrameHeading({ data }: NodeProps<FrameNode>) {
  const { t } = useAgsdlTranslation();
  return <div className="agsdl-composition-heading-anchor">
    <button type="button" className="agsdl-composition-heading nodrag nopan" onClick={event => { event.stopPropagation(); data.fold(); }}
      aria-label={`${t("agsdl.graphInteraction.fold")} · ${data.title}`} title={t("agsdl.graphInteraction.fold")}>
      <Layers size={12} aria-hidden="true" />
      <span>{data.performer && <strong>{data.performer}</strong>}{data.performer && " · "}{data.title}</span>
      <ChevronUp size={12} aria-hidden="true" />
    </button>
  </div>;
}
/** A legend sample: a connection arriving on a block border, in the flow colour. */
function LegendSample({ children }: { children: ReactNode }) {
  return <svg className="agsdl-legend-sample" width="44" height="18" viewBox="0 0 44 18" aria-hidden="true">{children}<path className="is-border" d="M40 2v14" /></svg>;
}
const nodeTypes = { workflow: WorkflowNode, frame: CompositionFrame, frameHeading: CompositionFrameHeading };
const edgeTypes = { workflow: WorkflowEdge };
const fitOptions = { padding: 0.08, minZoom: 0.1, maxZoom: 1.15 };

function Canvas({ cards: declaredCards, edges: declaredEdges, entry: declaredEntry, compositions = [], declarations = [], selected, select, title, changedPaths = [], trackedTasks = {}, nativeActivations = {}, occurrenceBadges = {}, selectionMode = "inspect", highlightNextSteps = false, showTaskStates = false, openOnClick = false, onAttach, onOpenTask, onInspect, onOpenComposition }: {
  cards: ViewerCard[];
  edges: ViewerEdge[];
  /** The step that receives the entry Message. */
  entry?: string;
  /** Composition graphs, unfolded in place from their composition steps. */
  compositions?: ViewerGraph[];
  /** Document declarations, read by the hover previews. */
  declarations?: ViewerCard[];
  selected: string;
  select: (path: string) => void;
  title: (card: ViewerCard) => string;
  source?: string;
  changedPaths?: string[];
  trackedTasks?: Record<string, TrackedTask>;
  nativeActivations?: Record<string, NativeCardActivation>;
  /** Observed activations supplied by a captured run, keyed by static occurrenceId. Never sourcePath. */
  occurrenceBadges?: Readonly<Record<string, readonly WorkflowOccurrenceBadge030[]>>;
  selectionMode?: "inspect" | "select";
  highlightNextSteps?: boolean;
  showTaskStates?: boolean;
  openOnClick?: boolean;
  onAttach?: (path: string) => void;
  onOpenTask?: (path: string) => void;
  onInspect?: (path: string) => void;
  onOpenComposition?: (path: string) => void;
}) {
  const { t } = useAgsdlTranslation();
  const { ref, width, height } = useElementSize<HTMLDivElement>();
  const flow = useReactFlow<GraphNode>();
  const backgroundId = useId();
  const [canvasAnchor, setCanvasAnchor] = useState<HTMLDivElement | null>(null);
  const [paneMenu, setPaneMenu] = useState<{ left: number; top: number }>();
  const [dismissSignal, setDismissSignal] = useState(0);
  const [inspectedEdge, setInspectedEdge] = useState("");
  const [legend, setLegend] = useState(false);
  const focusEdge = useCallback((id: string, open: boolean) => {
    setInspectedEdge(current => open ? id : current === id ? "" : current);
  }, []);
  const [highlighted, setHighlighted] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [hovered, setHovered] = useState("");
  const [heights, setHeights] = useState<Record<string, number>>({});
  const [unfolded, setUnfolded] = useState<Set<string>>(() => new Set());
  const toggleComposition = (path: string) => { setHovered(""); setUnfolded(previous => { const next = new Set(previous); if (next.has(path)) next.delete(path); else next.add(path); return next; }); };
  const expansion = useMemo(() => expandCompositions(declaredCards, declaredEdges, compositions, unfolded, declarations), [declaredCards, declaredEdges, compositions, unfolded, declarations]);
  const { cards, edges: connections } = expansion;
  const entry = expansion.frames.find(frame => frame.path === declaredEntry)?.entry ?? declaredEntry;
  const highlightedCard = cards.find(card => card.path === highlighted);
  const active = selected && !cards.some(card => card.path === selected)
    ? highlightedCard && graphSourcePath(highlightedCard) === selected ? highlighted : cards.find(card => graphSourcePath(card) === selected)?.path ?? selected
    : selected || (highlightedCard ? highlighted : "");
  const presentation = useMemo(() => presentFocusedGraph(cards, connections, collapsed, active), [cards, connections, collapsed, active]);
  const nextSteps = new Set(highlightNextSteps && selected ? presentation.edges.flatMap(edge =>
    edge.source === active && edge.target !== active && edge.route030?.role === "normal" && !edge.exchangeOnly && !edge.dependency ? [edge.target] : []
  ) : []);
  // Revealing exchanges must not move the process cards.
  const overview = useMemo(() => presentGraph(cards, connections, collapsed, "overview"), [cards, connections, collapsed]);
  const framed = useMemo(() => expansion.frames.map(frame => frame.members), [expansion.frames]);
  const compact = showTaskStates || openOnClick;
  const layout = useMemo(() => layoutViewer(overview.cards, overview.edges, heights, framed, compact), [overview.cards, overview.edges, heights, framed, compact]);
  const bounds = useMemo(() => layout.nodes.length ? viewerLayoutBounds(layout) : undefined, [layout]);
  const minZoom = bounds && width && height ? Math.min(fitOptions.minZoom, width / (bounds.width * 4), height / (bounds.height * 4)) : fitOptions.minZoom;
  const focus = inspectedEdge || active || hovered;
  const neighborhood = graphNeighborhood(focus, presentation.edges);
  const hasFocus = Boolean(focus) && (presentation.cards.some(card => card.path === focus) || presentation.edges.some(edge => edge.id === focus));
  // Fit the blocks and their side rails, within the same zoom limits as the initial view.
  const fit = useCallback(() => {
    if (!width || !height || !bounds) return;
    void flow.setViewport(getViewportForBounds(bounds, width, height, minZoom, showTaskStates ? 1 : fitOptions.maxZoom, fitOptions.padding));
  }, [flow, bounds, width, height, minZoom, showTaskStates]);
  const fitted = useRef<{ width: number; height: number } | null>(null);
  useEffect(() => {
    if (!width || !height || !layout.nodes.length ||
      (fitted.current?.width === width && fitted.current.height === height) || layout.nodes.some(node => heights[node.card.path] === undefined)) return;
    const timer = setTimeout(() => { fitted.current = { width, height }; fit(); }, 80);
    return () => clearTimeout(timer);
  }, [width, height, layout.nodes, heights, fit]);
  const groupMenu = useRef<HTMLDetailsElement>(null);
  const expandGroup = (id: string) => {
    if (groupMenu.current) groupMenu.current.open = false;
    setHovered("");
    setCollapsed(previous => { const next = new Set(previous); next.delete(id); return next; });
  };
  const toggleGroup = (id: string) => setCollapsed(previous => {
    const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next;
  });
  const displayTitle = (card: ViewerCard) => card.kind === "displayGroup" ? card.title : title(card);
  const agentKey = graphConversationKey;
  const agentSizes = new Map<string, number>();
  for (const card of presentation.cards) { const key = agentKey(card); if (key) agentSizes.set(key, (agentSizes.get(key) ?? 0) + 1); }
  const sharedSize = (card: ViewerCard) => { const key = agentKey(card); const size = key ? agentSizes.get(key)! : 0; return size > 1 ? size : undefined; };
  // Hovering a shared agent lights all of its blocks and fades the rest of the graph.
  const hoveredCard = presentation.cards.find(card => card.path === hovered);
  const hoveredAgent = hoveredCard && sharedSize(hoveredCard) ? agentKey(hoveredCard) : undefined;
  const nodes: GraphNode[] = layout.nodes.map(({ card, position }) => {
    const group = presentation.groups.find(group => group.id === card.path);
    const performer = group ? undefined : graphBlockPerformer(card, displayTitle(card), declarations);
    return {
      id: card.path, type: "workflow", position,
      // Preserve measured dimensions on focus updates without fixing CSS height.
      measured: heights[card.path] === undefined ? undefined : { width: VIEWER_CARD_WIDTH, height: heights[card.path] },
      style: { width: VIEWER_CARD_WIDTH },
      data: { card, title: displayTitle(card), kindLabel: group ? t("agsdl.designGraph.group", { defaultValue: "Group" }) : t(`agsdl.kind.${card.kind === "agent" ? "Agent" : card.kind}`, { defaultValue: card.kind }), active: active === card.path,
        // Blocks lead with who performs the step, then the action; routing steps have no performer.
        performer, inspected: !!highlightNextSteps && !!selected && active === card.path, next: nextSteps.has(card.path),
        related: hoveredAgent ? agentKey(card) === hoveredAgent ? "lit" : "faded" : undefined,
        entry: card.path === entry || Boolean(group?.members.some(member => member.path === entry)),
        subtitle: group ? t("agsdl.designGraph.members", { count: group.members.length, defaultValue: "{{count}} components" })
          : performer ? "" : card.kind === "approval" && card.edition030 ? t("agsdl.edition030.humanChoice") : card.kind === "compose" && card.edition030 ? "" : card.kind === "approval" && !card.approvalBinding && !card.approvers?.length ? t("agsdl.viewer.approverMissing") : "",
        select: path => { setHighlighted(path); if (selectionMode === "select") select(graphSourcePath(card)); }, inspect: path => { setHighlighted(path); (onInspect ?? select)(graphSourcePath(card)); }, expand: group ? () => expandGroup(group.id) : undefined, focus: setHovered,
        unfold: card.kind === "compose" && compositions.some(graph => graph.path === card.composition?.target) ? () => toggleComposition(card.path)
          : onOpenComposition && card.kind === "Composition" && compositions.some(graph => graph.path === card.path) ? () => onOpenComposition(card.path) : undefined,
        incoming: [...new Set(presentation.edges.filter(edge => edge.target === card.path).map(edge => displayTitle(presentation.cards.find(item => item.path === edge.source)!)))],
        outgoing: [...new Set(presentation.edges.filter(edge => edge.source === card.path).map(edge => displayTitle(presentation.cards.find(item => item.path === edge.target)!)))],
        details: group ? [] : blockDetails(card, declarations, [...declaredCards, ...cards, ...compositions.flatMap(graph => graph.cards)]),
        attach: !group && onAttach ? () => onAttach(graphSourcePath(card)) : undefined,
        openTask: !group && trackedTasks[card.path] && onOpenTask ? () => onOpenTask(card.path) : undefined,
        showTaskStates,
        openOnClick,
        dismissSignal,
        members: group?.members.map(title),
        changed: changedPaths.some(path => path === graphSourcePath(card) || (group?.members.some(member => graphSourcePath(member) === path))),
        pending: !isFlowDocumentContract(card.details.contract) && (card.kind === "Agent" || card.kind === "invoke") && !card.mission.trim(),
        occurrences: group ? undefined : occurrenceBadges[card.static030?.occurrenceId ?? card.path],
        native: group ? groupNativeState(group.members.flatMap(member => nativeActivations[member.path] ? [nativeActivations[member.path]] : []), group.members.length) : nativeActivations[card.path],
        task: group ? groupTaskState(group.members.flatMap(member => trackedTasks[member.path] ? [trackedTasks[member.path]] : []), group.members.length) : trackedTasks[card.path],
      },
    };
  });
  // Frames sit behind the steps they surround, in the space the layout kept for them.
  const frames: FrameNode[] = expansion.frames.flatMap(frame => {
    const members = layout.nodes.filter(node => frame.members.includes(node.card.path));
    const start = members.find(node => node.card.path === frame.entry);
    if (!members.length || !start) return [];
    // A loop inside the composition runs on a rail that the frame encloses too.
    const rails = layout.edges.filter(edge => frame.members.includes(edge.source) && frame.members.includes(edge.target))
      .flatMap(edge => layout.routes.get(edge.id)?.steps.flatMap(step => step.x === undefined ? [] : [step.x]) ?? []);
    const nestedLevels = Math.max(0, ...expansion.frames.filter(child => child.path.startsWith(`${frame.path}#`))
      .map(child => child.path.split('#').length - frame.path.split('#').length));
    const padding = VIEWER_FRAME.padding * (nestedLevels + 1);
    const headingSpace = VIEWER_FRAME.top + nestedLevels * (VIEWER_FRAME.top + VIEWER_FRAME.heading);
    const left = Math.min(...members.map(node => node.position.x), ...rails) - padding;
    const top = Math.min(...members.map(node => node.position.y)) - headingSpace;
    const right = Math.max(...members.map(node => node.position.x + VIEWER_CARD_WIDTH), ...rails) + padding;
    const bottom = Math.max(...members.map(node => node.position.y + node.height)) + padding;
    const step = declaredCards.find(card => card.path === frame.path)
      ?? compositions.flatMap(graph => graph.cards).find(card => graphSourcePath(card) === originalStepPath(frame.path));
    if (!step) return [];
    const data = { performer: graphBlockPerformer(step, displayTitle(step), declarations), title: displayTitle(step), fold: () => toggleComposition(frame.path) };
    // The heading sits on the incoming connection, where it enters the frame; a long one overhangs the border in the free band above the row.
    const center = start.position.x + VIEWER_CARD_WIDTH / 2, half = Math.min(center - left, right - center);
    return [
      { id: `frame:${frame.path}`, type: "frame", position: { x: left, y: top }, zIndex: -1, selectable: false, focusable: false, style: { width: right - left, height: bottom - top }, data },
      { id: `frame-heading:${frame.path}`, type: "frameHeading", position: { x: center - half, y: top }, selectable: false, focusable: false, style: { width: half * 2 }, data },
    ];
  });
  const measureNodes = (changes: NodeChange<GraphNode>[]) => {
    setHeights(previous => {
      let next = previous;
      for (const change of changes) {
        if (change.type !== "dimensions" || !change.dimensions || change.dimensions.height <= 0 ||
            previous[change.id] === change.dimensions.height) continue;
        if (next === previous) next = { ...previous };
        next[change.id] = change.dimensions.height;
      }
      return next;
    });
  };
  const activateEdge = (id: string) => {
    const edge = presentation.edges.find(edge => edge.id === id);
    if (!edge) return;
    if (presentation.groups.some(group => group.id === edge.source || group.id === edge.target)) {
      setCollapsed(previous => { const next = new Set(previous); next.delete(edge.source); next.delete(edge.target); return next; });
      return;
    }
    select(selected === edge.originals[0].id ? "" : edge.originals[0].id);
  };
  // A queue notch is a declared delivery policy, never an observed queue length.
  const queued = (path: string) => {
    const card = presentation.cards.find(item => item.path === path);
    return Boolean(card && graphDeliveryPolicy(card) === "queue" && sharedSize(card));
  };
  const litPaths = new Set(hoveredAgent ? presentation.cards.filter(card => agentKey(card) === hoveredAgent).map(card => card.path) : []);
  const edges: GraphEdge[] = presentation.edges.map(edge => {
    // The theme accent carries the flow, the theme's destructive colour the failures.
    const failure = isFailureEdge(edge);
    const focused = hasFocus && neighborhood.edges.has(edge.id);
    // Opaque mixes keep overlapping lines at the same intensity.
    const color = `color-mix(in srgb, rgb(var(--${failure ? "destructive" : "primary"})) ${focused ? 100 : 85}%, rgb(var(--background)))`;
    return {
      ...edge, type: "workflow", data: { route: layout.routes.get(edge.id) ?? routeViewerEdge(layout.nodes, edge), connection: edge, queued: !failure && queued(edge.target),
        sourceTitle: displayTitle(presentation.cards.find(card => card.path === edge.source)!),
        targetTitle: displayTitle(presentation.cards.find(card => card.path === edge.target)!),
        sourcePerformer: (() => { const source = presentation.cards.find(card => card.path === edge.source)!; return graphBlockPerformer(source, displayTitle(source), declarations); })(),
        dismissSignal, focusEdge,
        inspect: selectionMode === "inspect" ? () => activateEdge(edge.id) : undefined,
        inspectSource: () => presentation.groups.some(group => group.id === edge.source) ? expandGroup(edge.source) : (onInspect ?? select)(graphSourcePath(presentation.cards.find(card => card.path === edge.source)!)),
        inspectTarget: () => presentation.groups.some(group => group.id === edge.target) ? expandGroup(edge.target) : (onInspect ?? select)(graphSourcePath(presentation.cards.find(card => card.path === edge.target)!)),
      }, sourceHandle: failure ? "error" : "out", targetHandle: "in", label: undefined,
      ariaRole: "group" as const,
      ariaLabel: `${displayTitle(presentation.cards.find(card => card.path === edge.source)!)} → ${displayTitle(presentation.cards.find(card => card.path === edge.target)!)}`,
      markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color },
      style: { stroke: color, strokeWidth: focused ? 2 : 1.6, strokeDasharray: edge.exchangeOnly ? "3 4" : edge.dependency ? "7 4" : undefined,
        opacity: hoveredAgent && !litPaths.has(edge.source) && !litPaths.has(edge.target) ? 0.3 : undefined },
    };
  });
  const queues = edges.some(edge => edge.data?.queued);
  const clearSelection = () => { setHighlighted(""); setHovered(""); select(""); };
  return (
    <div ref={ref} className="agsdl-canvas" onKeyDown={event => { if (event.key === "Escape") clearSelection(); }}>
      <div ref={setCanvasAnchor} className="agsdl-canvas-content">
      <ReactFlow<GraphNode, GraphEdge>
        nodes={[...frames, ...nodes] as GraphNode[]} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} onNodesChange={measureNodes}
        nodesDraggable={false} nodesConnectable={false} nodesFocusable={false}
        edgesFocusable={false} edgesReconnectable={false} elementsSelectable={false}
        deleteKeyCode={null} selectionKeyCode={null} multiSelectionKeyCode={null}
        onEdgeMouseEnter={(_, edge) => setHovered(edge.id)} onEdgeMouseLeave={() => setHovered("")}
        onPaneContextMenu={event => { event.preventDefault(); setDismissSignal(value => value + 1); setPaneMenu({ left: event.clientX, top: event.clientY }); }}
        onMoveStart={() => { setDismissSignal(value => value + 1); setPaneMenu(undefined); }}
        onPaneClick={() => { setPaneMenu(undefined); clearSelection(); }} fitView fitViewOptions={{ ...fitOptions, minZoom, maxZoom: showTaskStates ? 1 : fitOptions.maxZoom }}
        minZoom={minZoom} maxZoom={1.8} zoomOnDoubleClick={false} proOptions={{ hideAttribution: true }}
      >
        <Panel position="top-left" className="agsdl-reading-tools">
          {presentation.groups.length > 0 && <details ref={groupMenu} className="agsdl-reading-groups">
            <summary title={t("agsdl.designGraph.groups", { defaultValue: "Groups" })}><Layers size={14} /><span className="sr-only">{t("agsdl.designGraph.groups", { defaultValue: "Groups" })}</span></summary>
            <div>{presentation.groups.map(group => <button key={group.id} onClick={() => { toggleGroup(group.id); if (groupMenu.current) groupMenu.current.open = false; }} aria-expanded={!collapsed.has(group.id)}>{group.title}<span>{collapsed.has(group.id) ? <Plus size={12} /> : <Minus size={12} />}</span></button>)}</div>
          </details>}
        </Panel>
        {selectionMode === "inspect" && presentation.cards.some(card => card.path === active) && <Panel position="top-right" className="agsdl-graph-controls">
          <button onClick={() => { const card = cards.find(card => card.path === active); if (card) select(graphSourcePath(card)); }} aria-label={t("agsdl.viewer.componentDetails")} title={t("agsdl.viewer.componentDetails")}><Info size={14} /></button>
        </Panel>}
        <Background id={backgroundId} color="rgb(var(--muted-foreground) / 0.2)" gap={20} size={1.5} />
        <Panel position="bottom-left" className="agsdl-graph-controls">
          {legend && <div className="agsdl-graph-legend" role="note">
            {/* Each sample ends on a block border, drawn as the short bar on the right. */}
            {nodes.some(node => node.data.entry) && <div><LegendSample><circle className="is-head" cx="7" cy="9" r="4.5" /><path d="M11.5 9H30" /><path className="is-head" d="M28 5.5l6 3.5-6 3.5z" /></LegendSample>{t("agsdl.viewer.legendEntry")}</div>}
            <div><LegendSample><path d="M2 9H30" /><path className="is-head" d="M28 5.5l6 3.5-6 3.5z" /></LegendSample>{t("agsdl.viewer.legendFlow")}</div>
            {queues && <div><LegendSample><path d="M2 9H24" /><path className="is-head" d="M22 5.5l6 3.5-6 3.5z" /><path d="M31 3v12M34 3v12" strokeLinecap="round" /></LegendSample>{t("agsdl.graph030.delivery.legend")}</div>}
            <div><svg width="44" height="18" aria-hidden="true"><path d="M9 9H39" stroke="color-mix(in srgb, rgb(var(--destructive)) 60%, rgb(var(--background)))" strokeWidth="1.4" /><circle cx="9" cy="9" r="7.5" fill="rgb(var(--background))" stroke="rgb(var(--destructive) / 0.4)" /><path d="M9 5.5v4M9 12.4v.1" stroke="rgb(var(--destructive))" strokeWidth="1.6" strokeLinecap="round" /></svg>{t("agsdl.viewer.legendError")}</div>
          </div>}
          <button onClick={() => void flow.zoomOut()} aria-label={t("agsdl.viewer.zoomOut")} title={t("agsdl.viewer.zoomOut")}><Minus size={14} /></button>
          <button onClick={() => void flow.zoomIn()} aria-label={t("agsdl.viewer.zoomIn")} title={t("agsdl.viewer.zoomIn")}><Plus size={14} /></button>
          <button onClick={fit} aria-label={t("agsdl.viewer.fit")} title={t("agsdl.viewer.fit")}><LocateFixed size={14} /></button>
          <button onClick={() => setLegend(value => !value)} aria-pressed={legend} aria-label={t("agsdl.viewer.legend")} title={t("agsdl.viewer.legend")}><List size={14} /></button>
        </Panel>
      </ReactFlow>
      </div>
      {paneMenu && canvasAnchor && <WorkflowGraphPopup anchor={canvasAnchor} position={paneMenu}
        label={t("agsdl.graphInteraction.canvasMenu")} onClose={() => setPaneMenu(undefined)} actions={[
          { label: t("agsdl.viewer.fit"), icon: <LocateFixed size={14} />, run: fit },
        ]} />}
    </div>
  );
}
export function WorkflowGraph(props: Parameters<typeof Canvas>[0]) {
  return <ReactFlowProvider><Canvas {...props} /></ReactFlowProvider>;
}
