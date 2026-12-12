import type { SchedulePolicy, ScheduleRepeat, ScheduleTiming } from "../../../services/ipc/architectSchedule";
import { useAgsdlTranslation } from "../../agsdl/useAgsdlTranslation";
import { DisclosureSummary } from "../../agsdl/DisclosureSummary";
import { Input } from "../../ui/Input";
import { Select } from "../../ui/Select";
import { selectClass } from "./launchModel";

export interface ScheduleFields {
  firstAt: string;
  repeat: ScheduleRepeat["kind"];
  hours: string;
  weekdays: number[];
  policy: SchedulePolicy;
}

export const initialScheduleFields: ScheduleFields = {
  firstAt: "", repeat: "once", hours: "1", weekdays: [],
  policy: { catchUp: true, allowOverlap: false, alwaysLatest: false },
};

const mondayIndex = (date: Date) => (date.getDay() + 6) % 7;
// Match chrono's last representable UTC date in the native scheduler.
const LAST_SCHEDULE_INSTANT = Date.UTC(262_142, 11, 31, 23, 59, 59, 999);
const maximumHours = (firstAtMs: number) => Math.floor((LAST_SCHEDULE_INSTANT - firstAtMs) / 3_600_000);

function parseFirstAt(raw: string): Date {
  const iso = raw.trim().replace(/^(\d{2})\/(\d{2})\/(\d{4})(?= )/, '$3-$2-$1').replace(' ', 'T');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(iso)) return new Date(NaN);
  const date = new Date(iso);
  const local = [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes()];
  return local.every((part, index) => part === Number(iso.split(/[-T:]/)[index])) ? date : new Date(NaN);
}

export function toScheduleTiming(fields: ScheduleFields, now: number): ScheduleTiming | null {
  const first = parseFirstAt(fields.firstAt);
  const firstAtMs = first.getTime();
  if (!Number.isFinite(firstAtMs) || firstAtMs <= now || first.getFullYear() > 9999) return null;
  if (fields.repeat === "hourly") {
    const hours = Number(fields.hours);
    if (!Number.isInteger(hours) || hours < 1 || hours > maximumHours(firstAtMs)) return null;
    return { firstAtMs, repeat: { kind: "hourly", hours } };
  }
  if (fields.repeat === "weekly") {
    return { firstAtMs, repeat: { kind: "weekly", weekdays: [...new Set([mondayIndex(first), ...fields.weekdays])] } };
  }
  return { firstAtMs, repeat: { kind: fields.repeat } };
}

export function LaunchScheduleFields({ value, onChange, editing, sharedFolder, disabled }: {
  value: ScheduleFields;
  onChange: (fields: ScheduleFields) => void;
  editing: boolean;
  sharedFolder: boolean;
  disabled: boolean;
}) {
  const { t, i18n } = useAgsdlTranslation();
  const french = i18n.resolvedLanguage?.split('-')[0] === 'fr';
  const localDate = value.firstAt.replace('T', ' ');
  const displayDate = french ? localDate.replace(/^(\d{4})-(\d{2})-(\d{2})(?= )/, '$3/$2/$1') : localDate;
  const first = parseFirstAt(value.firstAt);
  const firstDay = mondayIndex(first);
  const firstLabel = Number.isFinite(first.getTime())
    ? new Intl.DateTimeFormat(i18n.resolvedLanguage, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(first)
    : undefined;
  const labelDay = new Intl.DateTimeFormat(i18n.resolvedLanguage, { weekday: "short", timeZone: "UTC" });
  const kinds = ["once", "hourly", "daily", "weekly", "monthly"] as const;
  const policies = ["catchUp", "allowOverlap", "alwaysLatest"] as const;
  return <fieldset className="space-y-2 rounded-md border border-border px-3 py-2" disabled={disabled}>
    <legend className="px-1 font-medium">{t("agsdl.schedule.timing")}</legend>
    {!editing && <>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="min-w-0 space-y-1">
          <span className="block text-muted-foreground">{t("agsdl.schedule.firstAt")}</span>
          <Input data-testid="schedule-first-at" type="text" placeholder={t("agsdl.schedule.firstAtFormat")}
            value={displayDate} className="!h-7 text-xs tabular-nums"
            onChange={event => onChange({ ...value, firstAt: event.target.value })} />
          <span className="block text-xs text-muted-foreground">{t("agsdl.schedule.firstAtFormat")}</span>
        </label>
        <label className="space-y-1">
          <span className="block text-muted-foreground">{t("agsdl.schedule.repeat")}</span>
          <Select value={value.repeat} className={`${selectClass} !h-7`}
            onChange={event => onChange({ ...value, repeat: event.target.value as ScheduleRepeat["kind"] })}>
            {kinds.map(kind => <option key={kind} value={kind}>{t(`agsdl.schedule.${kind}`)}</option>)}
          </Select>
        </label>
        {value.repeat === "hourly" && <label className="space-y-1">
          <span className="block text-muted-foreground">{t("agsdl.schedule.hours")}</span>
          <Input type="number" min={1} max={firstLabel ? maximumHours(first.getTime()) : undefined} step={1} value={value.hours} className="!h-7 w-28 text-xs"
            onChange={event => onChange({ ...value, hours: event.target.value })} />
        </label>}
      </div>
      {firstLabel && <p className="!m-0 pt-1.5 font-medium text-muted-foreground">{firstLabel} · {Intl.DateTimeFormat().resolvedOptions().timeZone}</p>}
      {value.repeat === "weekly" && <fieldset className="space-y-1">
        <legend className="mb-1 font-medium">{t("agsdl.schedule.weekdays")}</legend>
        <div className="grid grid-cols-7 gap-1.5">
          {Array.from({ length: 7 }, (_, day) => <label key={day} className="relative">
            <input type="checkbox" className="peer sr-only" checked={day === firstDay || value.weekdays.includes(day)} disabled={day === firstDay}
              onChange={event => onChange({ ...value, weekdays: event.target.checked
                ? [...value.weekdays, day] : value.weekdays.filter(item => item !== day) })} />
            <span className="grid min-h-9 cursor-pointer place-items-center rounded-md border border-border px-1 peer-checked:border-primary peer-checked:bg-primary peer-checked:font-semibold peer-checked:text-primary-foreground peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-ring peer-disabled:cursor-default">
              {labelDay.format(Date.UTC(2024, 0, day + 1))}
            </span>
          </label>)}
        </div>
        {firstLabel && <p className="text-muted-foreground">{t("agsdl.schedule.includesFirstDay")}</p>}
      </fieldset>}
      {value.repeat === "monthly" && <p className="!m-0 text-muted-foreground">{t("agsdl.schedule.monthlyHint")}</p>}
    </>}
    <details className="agsdl-run-details border-t border-border pt-2">
      <DisclosureSummary>{t('agsdl.schedule.options')}</DisclosureSummary>
      <div className="space-y-2 pt-2">
      {policies.map(policy => <label key={policy} className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 accent-primary" checked={value.policy[policy]}
          onChange={event => onChange({ ...value, policy: { ...value.policy, [policy]: event.target.checked } })} />
        <span>{t(`agsdl.schedule.${policy}`)}
          {policy === "allowOverlap" && value.policy.allowOverlap && sharedFolder &&
            <span className="block text-foreground">{t("agsdl.schedule.sharedFolder")}</span>}
        </span>
      </label>)}
      </div>
    </details>
  </fieldset>;
}
