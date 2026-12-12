import { useCallback, useEffect, useState } from "react";
import { parseLaunchValues } from "../../services/agsdl/launchFields";
import { openExternalUrl } from "../../services/externalUrlOpener";
import { architectLaunch, type LaunchConfiguration, type LaunchModelOverrides, type LaunchPreview, type RemoteMcpSettings } from "../../services/ipc/architectLaunch";
import { architectSchedule, type ScheduledLaunch } from "../../services/ipc/architectSchedule";
import { architectLibrary, type BlueprintVersionSummary, type VersionKey } from "../../services/ipc/architectLibrary";
import { open } from "../../services/tauriDialog";
import { openWorkflowRun030, refreshArchiveRunAccess } from "../../services/workflowAgentTasks";
import { useAppStore } from "../../stores/useAppStore";
import { useArchitectLaunchStore } from "../../stores/useArchitectLaunchStore";
import { DisclosureSummary } from "../agsdl/DisclosureSummary";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { ArchitectDialogShell } from "../architect/ArchitectDialogShell";
import { Skeleton } from "../shared/Skeleton";
import { Button } from "../ui/Button";
import { GroupCombobox } from "../ui/GroupCombobox";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import { SpinnerIcon } from "../ui/SpinnerIcon";
import { Textarea } from "../ui/Textarea";
import { notify } from "../ui/toastService";
import { LaunchChecklist, ModelRow, SecretRow, pendingCount } from "./launch/LaunchChecklist";
import { LaunchConsent } from "./launch/LaunchConsent";
import { LaunchFieldsForm } from "./launch/LaunchFieldsForm";
import { LaunchMcpDetails, LaunchMcpNotes, LaunchMcpSettings } from "./launch/LaunchMcpDetails";
import { LaunchReach } from "./launch/LaunchReach";
import { initialScheduleFields, LaunchScheduleFields, toScheduleTiming, type ScheduleFields } from "./launch/LaunchScheduleFields";
import { LaunchFolderField, LaunchSummary } from "./launch/LaunchSummary";
import { availableModelsForAgent, comboboxClass, failureCode, failureText, isFolderFailure, isRecheckFailure, selectClass } from "./launch/launchModel";

interface SystemChoice {
  id: string;
  name: string;
  /** Launchable versions, newest first. */
  versions: BlueprintVersionSummary[];
}

export async function loadLaunchSystems(): Promise<SystemChoice[]> {
  const projects = await architectLibrary.listProjects();
  const groups = await Promise.all(projects.map(project => architectLibrary.listBlueprints(project.id)));
  return Promise.all(groups.flatMap(group => group.map(async blueprint => ({
    id: blueprint.id,
    name: blueprint.name,
    versions: (await architectLibrary.listVersions(blueprint.id))
      .filter(version => version.storageState === "archive").sort((a, b) => b.number - a.number),
  }))));
}

/** The secrets a version's tools ask for, with their stored state. The values never come back. */
export function ArchiveRunSecrets({ version, onClose }: { version: VersionKey; onClose: () => void }) {
  const { t } = useAgsdlTranslation();
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<LaunchPreview>();
  const [failed, setFailed] = useState(false);
  const { blueprintId, number } = version;
  useEffect(() => {
    let active = true;
    setFailed(false);
    void architectLaunch.prepare({ blueprintId, number }).then(value => {
      if (active) setPreview(value);
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [blueprintId, number, revision]);
  return <ArchitectDialogShell title={t("agsdl.launch.secrets")} onClose={onClose}
    footer={<button type="button" onClick={onClose}>{t("agsdl.close")}</button>}>
    {!preview && !failed && <div role="status" className="space-y-2">
      <p className="!m-0 flex items-center gap-2"><SpinnerIcon size={13} />{t("agsdl.launch.checking")}</p><Skeleton className="h-8" />
    </div>}
    {failed && <p role="alert" className="!m-0 text-red-500">{t("agsdl.launch.failed")}{" "}
      <button type="button" className="agsdl-link" onClick={() => setRevision(current => current + 1)}>{t("agsdl.retry")}</button></p>}
    {preview && !preview.secrets.length && <p className="!m-0 text-muted-foreground">
      {t(preview.blockers.some(blocker => Object.hasOwn(preview.remoteMcpSetup, blocker.subject))
        ? "agsdl.launch.mcp.configureInLaunch" : "agsdl.launch.noSecrets")}
    </p>}
    {preview?.secrets.map(secret => {
      const remote = Object.hasOwn(preview.remoteMcp, secret.server) ? preview.remoteMcp[secret.server] : undefined;
      return <SecretRow key={JSON.stringify([secret.server, secret.name, remote])}
        version={version} secret={secret} configuration={preview.configuration}
        stdio={preview.permissions.mcpServers[secret.server]?.transport.type === "local"}
        remote={remote} onSaved={() => setRevision(current => current + 1)} />;
    })}
  </ArchitectDialogShell>;
}

interface Problem { message: string; technical: string; recheck: boolean }

export default function ArchitectLaunchDialog({ initialVersion, schedule, onClose }: {
  initialVersion?: VersionKey;
  schedule?: { existing?: ScheduledLaunch; onSaved: () => void };
  onClose?: () => void;
}) {
  const { t, i18n } = useAgsdlTranslation();
  const closeLaunch = useArchitectLaunchStore(state => state.close);
  const close = onClose ?? closeLaunch;
  const guided = !initialVersion && !schedule;
  const automaticFolder = !schedule;
  const [step, setStep] = useState<"system" | "details" | "review">("system");
  const existing = schedule?.existing;
  const [scheduleFields, setScheduleFields] = useState(() => ({
    ...initialScheduleFields, policy: existing?.policy ?? initialScheduleFields.policy,
  }));
  const [systems, setSystems] = useState<SystemChoice[]>();
  const [systemsFailed, setSystemsFailed] = useState(false);
  const [systemsRevision, setSystemsRevision] = useState(0);
  const [blueprintId, setBlueprintId] = useState(initialVersion?.blueprintId ?? "");
  const [number, setNumber] = useState(initialVersion?.number);
  const [preview, setPreview] = useState<LaunchPreview>();
  const [unavailableVersion, setUnavailableVersion] = useState<VersionKey>();
  const [confirmedFolderToken, setConfirmedFolderToken] = useState<string | null>(null);
  const [modelOverrides, setModelOverrides] = useState<LaunchModelOverrides>(existing?.modelOverrides ?? {});
  const [configuration, setConfiguration] = useState<LaunchConfiguration | undefined>(existing?.configuration);
  const [message, setMessage] = useState(existing?.startMessage ?? "");
  const [fieldInputs, setFieldInputs] = useState(() => new Map(
    Object.entries(existing?.launchValues ?? {}).map(([key, value]) => [key, String(value)]),
  ));
  const standaloneProjects = useAppStore(state => state.standaloneProjects);
  const projectGroups = useAppStore(state => state.projectGroups);
  const projects = new Map([...projectGroups.flatMap(group => group.projects), ...standaloneProjects]
    .map(project => [project.id, project.name]));
  const [projectId, setProjectId] = useState(() => schedule
    ? existing?.configuration.projectId ?? "" : useAppStore.getState().selectedProjectId ?? "");
  const [name, setName] = useState<string>();
  const [openedAt] = useState(() => new Date());
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [consent, setConsent] = useState(false);
  const [revision, setRevision] = useState(0);
  const [problem, setProblem] = useState<Problem>();
  const [notice, setNotice] = useState("");
  const selected = systems?.find(system => system.id === blueprintId);
  const alwaysLatest = !!schedule && scheduleFields.policy.alwaysLatest;
  const latestNumber = selected?.versions[0]?.number;
  const requestedNumber = alwaysLatest ? latestNumber : number;
  const usable = selected?.versions.filter(option =>
    !(unavailableVersion?.blueprintId === blueprintId && unavailableVersion.number === option.number)) ?? [];
  const version = requestedNumber === undefined ? usable[0] : usable.find(option => option.number === requestedNumber);
  const versionMissing = !!systems && requestedNumber !== undefined && !version;
  const versionNumber = version?.number;

  const reset = useCallback(() => {
    setFieldInputs(new Map());
    setPreview(undefined);
    setChecking(false);
    setConfiguration(undefined);
    setModelOverrides({});
    setConfirmedFolderToken(null);
    setProblem(undefined);
    setNotice("");
    setConsent(false);
  }, []);
  const handleUnavailableArchive = useCallback((key: VersionKey) => {
    if (alwaysLatest) {
      reset();
      setMessage("");
      setSystemsRevision(value => value + 1);
    } else {
      setNumber(key.number);
      setPreview(undefined);
      setChecking(false);
    }
    setConsent(false);
    setUnavailableVersion(key);
    if (guided) setStep("system");
  }, [alwaysLatest, guided, reset]);

  useEffect(() => {
    let active = true;
    setSystemsFailed(false);
    void loadLaunchSystems().then(value => {
      if (!active) return;
      // Nothing is preselected unless the window was opened for a version: starting the wrong system is worse than one more click.
      setSystems(value);
    }, () => { if (active) setSystemsFailed(true); });
    return () => { active = false; };
  }, [initialVersion, systemsRevision]);

  useEffect(() => {
    if (versionNumber === undefined) return;
    let active = true;
    void architectLaunch.prepare({ blueprintId, number: versionNumber }, configuration, modelOverrides, automaticFolder).then(value => {
      if (!active) return;
      setPreview(value);
      setChecking(false);
    }, failure => {
      if (!active) return;
      setPreview(undefined);
      setChecking(false);
      if (failureCode(failure) === "ARCHIVE_UNAVAILABLE") {
        handleUnavailableArchive({ blueprintId, number: versionNumber });
      } else {
        setProblem({ ...failureText(failure, t), recheck: true });
      }
    });
    return () => { active = false; };
  }, [blueprintId, versionNumber, configuration, modelOverrides, automaticFolder, revision, t, handleUnavailableArchive]);

  const current = preview?.version.blueprintId === blueprintId && preview.version.number === versionNumber ? preview : undefined;
  const folderConfirmed = !!current?.folderReuseToken && current.folderReuseToken === confirmedFolderToken;
  const pending = current ? pendingCount(current, folderConfirmed) : 0;
  const fields = current?.launchFields;
  const launchValues = fields ? parseLaunchValues(fields, fieldInputs) : undefined;
  const release = fieldInputs.get("release")?.trim();
  const date = openedAt.toLocaleString(i18n.resolvedLanguage, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const suggestedName = selected && `${selected.name.slice(0, 76)} · ${(release || date).slice(0, 40)}`;
  const runName = name ?? suggestedName ?? "";
  const messageMissing = !fields && !!current?.startMessageRequired && !message.trim();
  const settled = !!current && !checking && !pending;
  const timing = schedule && !existing ? toScheduleTiming(scheduleFields, Date.now()) : null;
  const timingMissing = !!schedule && !existing && !timing;
  const ready = settled && !busy && !messageMissing && launchValues !== null && !timingMissing;
  const choosingSystem = guided && step === "system";
  const enteringDetails = guided && step === "details";
  const checkingLaunch = guided && step === "review";
  const inputsReady = !!current && !checking && launchValues !== null && !messageMissing;
  const canProceed = choosingSystem ? !!version : enteringDetails ? inputsReady : ready;
  const choosing = !!systems && !blueprintId;
  const reason = busy ? undefined : choosing ? t("agsdl.launch.chooseSystemReason") : !current && problem ? t("agsdl.launch.recheckReason") : !current || checking ? t("agsdl.launch.checkingReason")
    : pending && !enteringDetails ? t("agsdl.launch.remaining", { count: pending }) : launchValues === null ? t("agsdl.launch.fields.invalidValues") : messageMissing ? t("agsdl.launch.messageRequired")
    : timingMissing ? t("agsdl.schedule.invalidTiming") : undefined;
  const replaced = Object.keys(modelOverrides).filter(agent => !current?.blockers.some(blocker => blocker.code === "modelUnavailable" && blocker.subject === agent));

  const recheck = useCallback(() => {
    setProblem(undefined);
    setChecking(true);
    setRevision(value => value + 1);
  }, []);
  const installArgenticConfig = async (file: File) => {
    setBusy(true);
    try {
      if (file.size > 256 * 1024) throw { code: "ARGENTIC_PROVIDER_CONFIG" };
      await architectLaunch.installArgenticConfig(await file.text());
      recheck();
    } catch (failure) {
      setProblem({ ...failureText(failure, t), recheck: true });
    } finally {
      setBusy(false);
    }
  };
  const argenticConfigInput = <label className="block text-xs">
    {t("agsdl.launch.argenticConfigImport")}
    <input type="file" accept=".json,application/json" disabled={busy} className="block text-xs"
      onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void installArgenticConfig(file);
      }} />
  </label>;
  const changeScheduleFields = (next: ScheduleFields) => {
    const nextNumber = next.policy.alwaysLatest ? latestNumber : number ?? usable[0]?.number;
    if (nextNumber !== versionNumber) reset();
    setScheduleFields(next);
  };
  const changeWorkingFolder = (workingFolder: string | null) => {
    setChecking(true);
    setProblem(undefined);
    setConfirmedFolderToken(null);
    setConfiguration(previous => ({ ...(previous ?? current?.configuration), workingFolder }));
  };
  const chooseFolder = async () => {
    try {
      const folder = await open({ directory: true });
      if (folder) changeWorkingFolder(folder);
    } catch {
      setProblem({ message: t("agsdl.launch.failed"), technical: "", recheck: false });
    }
  };
  const folderControls = {
    selectedFolder: current?.configuration.workingFolder ?? null,
    automaticFolder: current?.automaticWorkingFolder,
    disabled: busy || checking,
    onChooseFolder: () => void chooseFolder(),
    onUseAutomatic: automaticFolder ? () => changeWorkingFolder(null) : undefined,
  };
  const setMcpSettings = (server: string, url: string, settings: RemoteMcpSettings) => {
    if (!current) return;
    setConsent(false);
    setChecking(true);
    setNotice("");
    setConfiguration(previous => {
      const base = previous ?? current.configuration;
      const remoteMcp = base.remoteMcp ?? {};
      const endpoints = Object.hasOwn(remoteMcp, server) ? remoteMcp[server] : {};
      return { ...base, remoteMcp: { ...remoteMcp, [server]: { ...endpoints, [url]: settings } } };
    });
  };
  const override = (agent: string, model: string) => {
    setChecking(true);
    setModelOverrides(previous => {
      if (model) return { ...previous, [agent]: { name: model } };
      const next = { ...previous };
      delete next[agent];
      return next;
    });
  };

  const start = async () => {
    if (!ready || !current) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const launch = {
        version: current.version,
        configuration: { ...current.configuration, projectId: projects.has(projectId) ? projectId : undefined },
        startMessage: !fields && current.startMessageRequired ? message : null,
        ...(launchValues ? { launchValues } : {}),
        name: schedule ? null : runName.trim() || suggestedName || null,
        consentToken: consent ? current.consentToken : null,
        folderReuseToken: folderConfirmed ? confirmedFolderToken : null,
        modelOverrides,
      };
      if (schedule) {
        await architectSchedule.save({ id: existing?.id ?? null, launch, timing, policy: scheduleFields.policy });
        schedule.onSaved();
        close();
        return;
      }
      const { identity, source } = await architectLaunch.start(launch);
      close();
      void refreshArchiveRunAccess().catch(() => {});
      // Nothing opens by itself: the run is one click away. The start message stays out of the notice.
      notify.actionRequired(t("agsdl.launch.launched"), {
        tone: "info",
        description: [launch.name, launch.name?.startsWith(selected?.name ?? '') ? undefined : selected?.name, t("agsdl.library.version", { number: current.version.number })].filter(Boolean).join(" · "),
        actions: [{ label: t("agsdl.launch.viewRun"), onClick: () => {
          useAppStore.getState().setMode("Implement");
          const target = { scope: { ...identity, source }, conversationId: source.owner.planId };
          openWorkflowRun030(target);
        } }],
      });
    } catch (failure) {
      const code = failureCode(failure);
      if (isRecheckFailure(code)) {
        setConsent(false);
        if (isFolderFailure(code)) setConfirmedFolderToken(null);
        recheck();
        if (code === "WORKING_FOLDER_UNAVAILABLE") {
          setProblem({ message: t("agsdl.launch.workingFolderUnavailable"), technical: code, recheck: true });
        }
      } else if (code === "ARCHIVE_UNAVAILABLE") {
        handleUnavailableArchive(current.version);
      } else {
        const text = failureText(failure, t);
        if (code.startsWith("INVALID_SCHEDULE_")) text.message = t("agsdl.schedule.invalidTiming");
        if (code === "SCHEDULE_CHANGED" || code === "SCHEDULE_LATEST_CHANGED") text.message = t("agsdl.schedule.changed");
        if (code === "SCHEDULE_LATEST_CHANGED") {
          reset();
          setSystemsRevision(value => value + 1);
        }
        setProblem({ ...text, recheck: false });
      }
    } finally {
      setBusy(false);
    }
  };
  const proceed = () => {
    if (!canProceed) return;
    if (choosingSystem) { setStep("details"); return; }
    if (enteringDetails) { setStep("review"); return; }
    if (!ready || !current) return;
    if (!consent && current.consentToken) setConsent(true);
    else void start();
  };
  const canGoBack = consent || (guided && step !== "system");
  const goBack = () => {
    if (consent) setConsent(false);
    else if (checkingLaunch) setStep("details");
    else if (enteringDetails) setStep("system");
    else close();
  };
  const showContext = !guided || choosingSystem;
  const showInputs = !guided || enteringDetails;
  const showChecks = !guided || checkingLaunch;

  const versionLabel = version && t("agsdl.library.version", { number: version.number });
  const title = consent ? t("agsdl.launch.permissions")
    : schedule ? t(existing ? "agsdl.schedule.configure" : "agsdl.schedule.create")
    : initialVersion && selected ? t("agsdl.launch.titleNamed", { name: selected.name }) : t("agsdl.launch.title");
  const subtitle = consent ? [!guided && t("agsdl.launch.step2"), selected?.name, versionLabel, t("agsdl.inbox.local")].filter(Boolean).join(" · ")
    : schedule && selected ? [selected.name, projects.get(projectId)].filter(Boolean).join(" · ") : undefined;
  const nothingToLaunch = !!systems && !systems.some(system => system.versions.length > 0) && !initialVersion;
  const showSystemPicker = !!systems && !nothingToLaunch && (!initialVersion || !selected);
  const noVersion = !!systems && !!selected && !selected.versions.length;
  /** Only systems with a saved version can be started: the others would be dead ends in the list. */
  const launchable = (systems ?? []).filter(system => system.versions.length > 0).map(({ id, name }) => ({ id, name }));
  const primary = t(busy ? schedule ? "agsdl.schedule.saving" : "agsdl.launch.starting"
    : choosingSystem || enteringDetails || (!consent && current?.consentToken) ? "agsdl.launch.continue"
    : schedule ? "agsdl.schedule.save" : consent ? "agsdl.launch.approve" : "agsdl.launch.start");
  const statusText = choosingSystem && version ? undefined : reason;
  const stages = [
    ["system", t("agsdl.launch.system")],
    ["details", t("agsdl.launch.wizard.details")],
    ["review", t("agsdl.launch.wizard.review")],
  ] as const;
  const replacedModels = current && replaced.length > 0 && <div className="space-y-2">
    <p className="!m-0 text-muted-foreground">{t("agsdl.launch.replacedModels")}</p>
    {replaced.map(agent => <ModelRow key={agent} agent={agent} resolved availableModels={availableModelsForAgent(current, agent)}
      overrides={modelOverrides} disabled={busy || checking} onOverride={override} />)}
  </div>;

  const openArchitect = <Button size="sm" variant="secondary" className="!h-7 !px-3 !py-0 text-xs"
    onClick={() => { close(); useAppStore.getState().setMode("Architect"); }}>{t("agsdl.launch.openArchitect")}</Button>;

  return <ArchitectDialogShell title={title} subtitle={subtitle} locked={busy} onClose={close}
    bodyClassName={guided ? "flex flex-col gap-3" : undefined}
    footer={<div className={guided ? "flex w-full flex-wrap items-center gap-x-3 gap-y-2" : "contents"}>
      <span className={`mr-auto self-center text-[11px] text-muted-foreground ${guided ? "basis-36 empty:basis-0" : ""}`}
        role="status">{!consent && statusText}</span>
      <div className={guided ? "ml-auto flex shrink-0 items-stretch gap-2" : "contents"}>
        <button type="button" disabled={busy} onClick={goBack}>
          {t(canGoBack ? "agsdl.launch.back" : "agsdl.cancel")}
        </button>
        <button type="button" className="agsdl-action-button is-primary" disabled={!canProceed} title={consent ? undefined : statusText} onClick={proceed}>
          {busy && <SpinnerIcon size={12} />}{primary}
        </button>
      </div>
    </div>}>
    {guided && <>
      <span className="sr-only" aria-live="polite">{!consent && stages.find(([id]) => id === step)?.[1]}</span>
      <ol className="!m-0 grid list-none grid-cols-3 gap-3 !p-0 text-[11px]">
        {stages.map(([id, label]) => <li key={id} aria-current={step === id ? "step" : undefined}
          className="border-b-2 border-border pb-2 text-muted-foreground aria-[current=step]:border-primary aria-[current=step]:font-semibold aria-[current=step]:text-foreground">
          {label}
        </li>)}
      </ol>
    </>}
    {systemsFailed && <p role="alert" className="!m-0 text-red-500">{t("agsdl.launch.systemsFailed")}{" "}
      <button type="button" className="agsdl-link" onClick={() => setSystemsRevision(value => value + 1)}>{t("agsdl.retry")}</button></p>}
    {!systems && !systemsFailed && <div role="status" className="space-y-2">
      <p className="!m-0 flex items-center gap-2"><SpinnerIcon size={13} />{t("agsdl.launch.checking")}</p>
      <Skeleton className="h-8" /><Skeleton className="h-16" />
    </div>}
    {nothingToLaunch && <div role="status" className="space-y-2">
      <p className="!m-0">{t("agsdl.launch.noSystems")}</p>{openArchitect}
    </div>}
    {!consent && <>
      {/* Until a system is chosen the list opens below the field, with room to read it. */}
      {showContext && showSystemPicker && <div className={`space-y-1 ${blueprintId ? "" : "min-h-52"}`}>
        <span className="block font-medium">{t("agsdl.launch.system")}</span>
        <GroupCombobox projectGroups={launchable} selectedGroupId={blueprintId || null} placeholder={t("agsdl.launch.chooseSystem")}
          ariaLabel={t("agsdl.launch.system")} inputClassName={guided ? `${comboboxClass} !h-8` : comboboxClass}
          noneLabel={null} emptyLabel={t("agsdl.launch.noSystemMatch")} optionIcon="layout-template"
          onSelect={id => {
            if (busy || (id ?? "") === blueprintId) return;
            setBlueprintId(id ?? "");
            setNumber(undefined);
            if (guided) { setName(undefined); setMessage(""); }
            reset();
          }} />
      </div>}
      {noVersion && <div role="status" className="space-y-2"><p className="!m-0">{t("agsdl.launch.noVersion")}</p>{openArchitect}</div>}
      {versionMissing && <div role="alert" className="space-y-1">
        <p className="!m-0 text-red-500">{t("agsdl.launch.versionMissing", { number: requestedNumber })}</p>
        {(alwaysLatest || guided) && <button type="button" className="agsdl-link" onClick={() => {
          setUnavailableVersion(undefined);
          setSystemsRevision(value => value + 1);
        }}>{t("agsdl.retry")}</button>}
        {!alwaysLatest && usable.length > 0 && <Select className={selectClass} aria-label={t("agsdl.launch.versionLabel")} value=""
          onChange={event => { setNumber(Number(event.target.value)); reset(); }}>
          <option value="" disabled>{t("agsdl.launch.chooseVersion")}</option>
          {usable.map(option => <option key={option.number} value={option.number}>{t("agsdl.library.version", { number: option.number })}</option>)}
        </Select>}
      </div>}
      {selected && version && (showContext || showInputs) && <div className="space-y-2">
        {showContext && projects.size > 0 && <label className="block space-y-1">
          <span className="block font-medium">{t("agsdl.launch.destinationProject")}</span>
          <Select className={guided ? `${selectClass} !h-8` : selectClass} value={projects.has(projectId) ? projectId : ""} disabled={busy}
            onChange={event => setProjectId(event.target.value)}>
            <option value="">{t("agsdl.launch.withoutProject")}</option>
            {[...projects].map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </Select>
        </label>}
        {showInputs && !schedule && <label className="block space-y-1">
          <span className="block font-medium">{t("agsdl.launch.runName")}</span>
          <Input className={guided ? "!h-8 text-xs" : "!h-7 text-xs"} maxLength={120} value={runName} placeholder={suggestedName} disabled={busy}
            onChange={event => setName(event.target.value)} />
        </label>}
      </div>}
      {showInputs && fields && current && <LaunchFieldsForm schema={fields} hint={current.startMessageHint} values={fieldInputs} disabled={busy}
        onChange={(key, value) => setFieldInputs(previous => new Map(previous).set(key, value))} />}
      {showInputs && !fields && current?.startMessageRequired && <div className="space-y-1">
        <label htmlFor="launch-start-message" className="block font-medium">{t(current.runInputSchema ? "agsdl.launch.jsonInput" : "agsdl.launch.message")}</label>
        {current.startMessageHint && <p className="!m-0 whitespace-pre-wrap break-words text-[11px] text-muted-foreground">
          {t("agsdl.launch.authorHint", { hint: current.startMessageHint })}</p>}
        <Textarea id="launch-start-message" rows={3} className="text-xs" value={message} disabled={busy}
          placeholder={current.runInputSchema ? undefined : current.startMessageHint ? undefined : t("agsdl.launch.messagePlaceholder")} onChange={event => setMessage(event.target.value)}
          onKeyDown={event => { if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { event.preventDefault(); proceed(); } }} />
      </div>}
      {showContext && version && selected && <LaunchSummary compact={guided} scheduled={!!schedule} versions={alwaysLatest ? [version] : usable} versionNumber={version.number} note={current?.note ?? version.note ?? null}
        showFolder={!guided && (automaticFolder || current?.workingFolderMode === "atLaunch")}
        folderControls={folderControls} checking={(!current && !problem) || checking} disabled={busy}
        onVersion={value => { setNumber(value); reset(); }}>
        {!guided && replacedModels}
      </LaunchSummary>}
      {checkingLaunch && selected && version && (
        <dl aria-label={t("agsdl.launch.summary")}
          className="!m-0 grid gap-x-4 gap-y-3 rounded-lg border border-border bg-muted/25 px-3 py-3 sm:grid-cols-2">
          {[
            [t("agsdl.launch.runName"), runName.trim() || suggestedName],
            [t("agsdl.launch.system"), [selected.name, versionLabel].join(" · ")],
            [t("agsdl.launch.destinationProject"), projects.get(projectId) ?? t("agsdl.launch.withoutProject")],
            [t("agsdl.launch.where"), t("agsdl.inbox.local")],
          ].map(([label, value]) => <div key={label} className="min-w-0 space-y-1">
            <dt className="text-[11px] text-muted-foreground">{label}</dt>
            <dd className="!m-0 break-words font-medium">{value}</dd>
          </div>)}
          <div className="min-w-0 border-t border-border pt-3 sm:col-span-2">
            <dt className="sr-only">{t("agsdl.launch.folder")}</dt>
            <dd className="!m-0"><LaunchFolderField {...folderControls} /></dd>
          </div>
        </dl>
      )}
      {schedule && (current || (alwaysLatest && versionMissing)) && <LaunchScheduleFields value={scheduleFields} onChange={changeScheduleFields}
        editing={!!existing} sharedFolder={current?.workingFolderMode === "atLaunch"} disabled={busy} />}
      {version && !current && !problem && <div role="status" className="space-y-2"><Skeleton className="h-8" /></div>}
      {showChecks && current && <>
        <LaunchReach preview={current} />
        <LaunchMcpSettings preview={current} disabled={busy || checking} onChange={setMcpSettings} />
        <LaunchChecklist preview={current} overrides={modelOverrides} folderConfirmed={folderConfirmed} disabled={busy} checking={checking}
          onOverride={override} onChooseFolder={checkingLaunch ? undefined : () => void chooseFolder()}
          onConfirmFolder={confirmed => setConfirmedFolderToken(confirmed ? current.folderReuseToken : null)}
          onSecretSaved={secret => { setNotice(t("agsdl.launch.secretSaved", { name: secret.name })); setChecking(true); setRevision(value => value + 1); }}
          onOpenGuide={url => void openExternalUrl(url).catch(() => setProblem({ message: t("agsdl.launch.failed"), technical: "", recheck: false }))}
          onRecheck={recheck} />
        {guided && replacedModels}
        {!!current.argenticModels?.length && problem?.technical !== "ARGENTIC_PROVIDER_CONFIG" && argenticConfigInput}
        <LaunchMcpNotes preview={current} />
        <LaunchMcpDetails preview={current} />
        {notice && <p role="status" className="!m-0 text-[11px] text-emerald-500">{notice}</p>}
      </>}
    </>}
    {consent && current && <LaunchConsent preview={current} />}
    {problem && <div role="alert" className="space-y-1 rounded-md border border-red-500/40 bg-red-500/5 px-3 py-2">
      <p className="!m-0 whitespace-pre-line break-words text-red-500">{problem.message}</p>
      {problem.technical && <details className="agsdl-details !mt-1 !border-0 !pt-0">
        <DisclosureSummary>{t("agsdl.viewer.technicalDetails")}</DisclosureSummary>
        <p className="!m-0 break-words font-mono text-[11px]">{problem.technical}</p>
      </details>}
      {problem.technical === "ARGENTIC_PROVIDER_CONFIG" && argenticConfigInput}
      {problem.recheck && <Button size="sm" variant="ghost" className="!h-7 !px-3 !py-0 text-xs" onClick={recheck}>{t("agsdl.launch.recheck")}</Button>}
    </div>}
  </ArchitectDialogShell>;
}
