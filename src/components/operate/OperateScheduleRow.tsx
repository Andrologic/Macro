import { architectSchedule, type ScheduleAction, type ScheduledLaunch } from "../../services/ipc/architectSchedule";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { notify } from "../ui/toastService";
import { OperateElapsed, OperateMenuItem, useOperateFormat } from "./OperateColumnParts";
import { OperateChip, OperateContext, OperateGestureLabel, OperateMeta, OperateRow } from "./OperateRow";

export function OperateScheduleRow({ schedule, attention = false, nowMs, open, refresh }: {
  schedule: ScheduledLaunch;
  attention?: boolean;
  nowMs: number;
  open: (schedule: ScheduledLaunch, number: number) => void;
  refresh: () => void;
}) {
  const { t } = useAgsdlTranslation();
  const { full } = useOperateFormat();
  const { id, systemLabel, version, latestNumber, nextAtMs, issueCode, issueAtMs, policy, suspended, starting } = schedule;
  const invalid = issueCode === "INVALID_SCHEDULE_DATA";
  const hasUpdate = !invalid && latestNumber > version.number;
  const configure = () => open(schedule, policy.alwaysLatest ? latestNumber : version.number);
  const update = () => open(schedule, latestNumber);
  const act = (action: ScheduleAction) => {
    void architectSchedule.act(id, action).then(refresh, () => {
      notify.error(t("agsdl.schedule.actionFailed"));
    });
  };
  const detail = starting && !suspended ? t("agsdl.launch.starting")
    : nextAtMs === null ? t("agsdl.schedule.done") : t(suspended ? "agsdl.schedule.suspended" : "agsdl.schedule.nextAt", { date: full(nextAtMs) });
  const reason = invalid ? t("agsdl.schedule.invalidData")
    : issueCode === "SCHEDULE_OVERLAP" ? t("agsdl.schedule.overlapSkipped")
    : issueCode === "SCHEDULE_INTERRUPTED" ? t("agsdl.schedule.interrupted") : t("agsdl.schedule.failed");
  const versionNote = t("agsdl.library.version", { number: version.number });
  const note = invalid ? reason : hasUpdate ? t("agsdl.schedule.newVersion", { number: latestNumber }) : versionNote;
  // The system names the schedule; its next start or its incident is the fact under it.
  return <OperateRow status={attention ? { icon: "triangle-alert", tone: "amber" }
    : { icon: suspended ? "pause" : "clock", tone: "muted" }} prominent={attention}
    title={systemLabel}
    context={<OperateContext system={t("agsdl.schedule.timing")} run={attention ? versionNote : undefined} />}
    time={attention && issueAtMs !== null ? <OperateElapsed ms={nowMs - issueAtMs} at={issueAtMs} /> : undefined}
    meta={attention ? <OperateMeta word={reason} tone="amber" />
      : <OperateMeta parts={[<span key="detail" title={detail}>{detail}</span>]} />}
    end={attention ? (invalid ? undefined : <OperateGestureLabel label={t("agsdl.inbox.action.review")} />)
      : <OperateChip label={note} tone={invalid || hasUpdate ? "amber" : "muted"} title={note} />}
    openLabel={attention ? `${t("agsdl.inbox.action.review")} · ${systemLabel}` : t("agsdl.schedule.configure")}
    openTitle={`${systemLabel} · ${t("agsdl.schedule.configure")}`} menuLabel={t("agsdl.schedule.configure")}
    onOpen={invalid ? undefined : configure}
    quickAction={hasUpdate && !attention ? { icon: "arrow-up", label: t("agsdl.schedule.update"), onClick: update } : undefined}
    renderMenu={close => <>
      {hasUpdate && <OperateMenuItem icon="arrow-up" onClick={() => { close(); update(); }}>{t("agsdl.schedule.update")}</OperateMenuItem>}
      {!invalid && (nextAtMs !== null || starting) && <OperateMenuItem icon={suspended ? "play" : "pause"}
        onClick={() => { close(); act({ kind: suspended ? "resume" : "suspend" }); }}>
        {t(suspended ? "agsdl.schedule.resume" : "agsdl.schedule.suspend")}
      </OperateMenuItem>}
      {!invalid && issueAtMs !== null && <OperateMenuItem icon="check" onClick={() => { close(); act({ kind: "dismiss", atMs: issueAtMs }); }}>
        {t("agsdl.schedule.dismiss")}
      </OperateMenuItem>}
      <OperateMenuItem icon="trash" danger onClick={() => { close(); act({ kind: "delete" }); }}>{t("agsdl.schedule.remove")}</OperateMenuItem>
    </>} />;
}
