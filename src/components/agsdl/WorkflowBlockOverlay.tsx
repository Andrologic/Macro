import { cloneElement,useEffect,useId,useRef,useState,type ReactElement } from 'react';
import type { ViewerCard } from '../../services/agsdl/viewer';
import { useAgsdlTranslation } from './useAgsdlTranslation';
import { WorkflowGraphPopup,type GraphPopupAction } from './WorkflowGraphPopup';

export function WorkflowBlockOverlay({ card, title, actions, children, dismissSignal }: {
  card: ViewerCard; title: string; actions: GraphPopupAction[];
  children: ReactElement<{ 'aria-describedby'?: string; 'aria-description'?: string; 'aria-keyshortcuts'?: string }>; dismissSignal?: number;
}) {
  const { t } = useAgsdlTranslation();
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const suppressed = useRef(false);
  const [preview, setPreview] = useState(false);
  const [menu, setMenu] = useState<{ left: number; top: number }>();
  const id = useId();
  const description = typeof card.details.description === 'string' ? card.details.description.trim() : '';
  const show = () => { clearTimeout(timer.current); if (description && !suppressed.current && !menu) timer.current = setTimeout(() => setPreview(true), 450); };
  const hide = () => { clearTimeout(timer.current); setPreview(false); };
  const leave = () => { clearTimeout(timer.current); timer.current = setTimeout(() => setPreview(false), 120); };
  const close = () => { suppressed.current = true; hide(); setMenu(undefined); };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => { clearTimeout(timer.current); setPreview(false); setMenu(undefined); }, [dismissSignal]);
  return <div ref={setAnchor} className="agsdl-block-anchor"
    onMouseEnter={show} onMouseLeave={() => { leave(); suppressed.current = false; }}
    onFocus={show} onBlur={event => { if (event.currentTarget.contains(event.relatedTarget as Node)) return; hide(); suppressed.current = false; }}
    onClickCapture={event => { if (event.currentTarget.contains(event.target as Node)) { suppressed.current = true; hide(); } }}
    onContextMenu={event => {
      event.preventDefault(); event.stopPropagation(); hide(); suppressed.current = true;
      const rect = event.currentTarget.getBoundingClientRect();
      setMenu(event.clientX || event.clientY ? { left: event.clientX, top: event.clientY } : { left: rect.left, top: rect.bottom });
    }}
    onKeyDown={event => {
      if (card.edition030 && description && event.key === 'ArrowRight') {
        event.preventDefault(); event.stopPropagation(); clearTimeout(timer.current); setPreview(true);
        return;
      }
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      event.preventDefault(); event.stopPropagation(); hide(); suppressed.current = true;
      const rect = event.currentTarget.getBoundingClientRect(); setMenu({ left: rect.left, top: rect.bottom });
    }}>
    {cloneElement(children, {
      'aria-describedby': preview && description ? id : undefined,
      'aria-keyshortcuts': card.edition030 ? (description ? 'ArrowRight Shift+F10' : 'Shift+F10') : undefined,
      'aria-description': card.edition030 && description ? t('agsdl.graph030.keyboardHint') : undefined,
    })}
    {preview && description && !menu && anchor && <WorkflowGraphPopup anchor={anchor} id={id} label={title} onClose={close} onMouseEnter={() => clearTimeout(timer.current)} onMouseLeave={leave}>
      <p className="agsdl-block-description">{description}</p>
    </WorkflowGraphPopup>}
    {menu && anchor && <WorkflowGraphPopup anchor={anchor} position={menu} label={title} actions={actions} onClose={close} />}
  </div>;
}
