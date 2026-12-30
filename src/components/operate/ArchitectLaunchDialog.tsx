import { useCallback, useEffect, useState } from "react";
import { composeStartMessage } from "../../services/agsdl/startMessage";
import { EntryPrompt } from "../agsdl/EntryPrompt";
import { parseLaunchValues } from "../../services/agsdl/launchFields";
import { openExternalUrl } from "../../services/externalUrlOpener";
import { architectLaunch, type LaunchConfiguration, type LaunchModelOverrides, type LaunchPreview, type RemoteMcpSettings } from "../../services/ipc/architectLaunch";
import { architectLibrary, type BlueprintVersionSummary, type VersionKey } from "../../services/ipc/architectLibrary";
import { open } from "../../services/tauriDialog";
import { openWorkflowRun030, refreshArchiveRunAccess } from "../../services/workflowRunAccess";
import { operateSelectionSnapshot } from "../../services/operateWorkspace";
import { useAppStore } from "../../stores/useAppStore";
import { useArchitectLibraryStore } from "../../stores/useArchitectLibraryStore";
import { useArchitectLaunchStore } from "../../stores/useArchitectLaunchStore";
import { DisclosureSummary } from "../agsdl/DisclosureSummary";
import { useAgsdlTranslation } from "../agsdl/useAgsdlTranslation";
import { ArchitectPublicationDialog } from "../architect/ArchitectPublicationDialog";
import { ArchitectDialogShell } from "../architect/ArchitectDialogShell";
import { Skeleton } from "../shared/Skeleton";
import { Button } from "../ui/Button";
import { GroupCombobox } from "../ui/GroupCombobox";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import { SpinnerIcon } from "../ui/SpinnerIcon";
import { Textarea } from "../ui/Textarea";
import { notify } from "../ui/toastService";
import { LaunchChecklist, ModelRow, SecretRow } from "./launch/LaunchChecklist";
import { LaunchConsent } from "./launch/LaunchConsent";
import { LaunchFieldsForm } from "./launch/LaunchFieldsForm";
import { LaunchMcpDetails, LaunchMcpNotes, LaunchMcpSettings } from "./launch/LaunchMcpDetails";
import { LaunchReach } from "./launch/LaunchReach";
import { LaunchSummary } from "./launch/LaunchSummary";
import { availableModelsForAgent, comboboxClass, failureCode, failureText, isFolderFailure, isRecheckFailure, selectClass } from "./launch/launchModel";

interface SystemChoice {
  id: string;
  name: string;
  projectName: string;
  /** Launchable versions, newest first. */
  versions: BlueprintVersionSummary[];
}

export async function loadLaunchSystems() {
  const projects = await architectLibrary.listProjects();
  const groups = await Promise.allSettled(projects.map(project => architectLibrary.listBlueprints(project.id)));
  const blueprints = groups.flatMap((group, index) => group.status === "rejected" ? []
    : group.value.map(blueprint => ({ id: blueprint.id, name: blueprint.name, projectName: projects[index].name })));
  const results = await Promise.allSettled(blueprints.map(blueprint => architectLibrary.listVersions(blueprint.id)));
  const systems: SystemChoice[] = results.flatMap((result, index) => result.status === "rejected" ? [] : [{
    ...blueprints[index],
    versions: result.value.filter(version => version.storageState === "archive").sort((a, b) => b.number - a.number),
  }]);
  const partial = groups.some(group => group.status === "rejected") || systems.length !== blueprints.length;
  // A successfully read empty project is still a known part of the catalog.
  const failed = partial && !systems.length && !groups.some(group => group.status === "fulfilled" && !group.value.length);
  return { systems, partial, failed, choices: launchChoices(systems) };
}

function duplicateLabels(labels: string[]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const label of labels) {
    if (seen.has(label)) duplicates.add(label);
    seen.add(label);
  }
  return duplicates;
}

function launchChoices(systems: SystemChoice[]) {
  const available = systems.filter(system => system.versions.length > 0);
  const names = duplicateLabels(available.map(system => system.name));
  const labels = available.map(({ name, projectName }) => names.has(name) ? `${name} · ${projectName}` : name);
  const duplicates = duplicateLabels(labels);
  return available.map(({ id }, index) => ({
    id, name: duplicates.has(labels[index]) ? `${labels[index]} · ${id}` : labels[index],
  }));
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
    {failed && <p role="alert" className="!m-0 text-destructive">{t("agsdl.launch.failed")}{" "}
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

interface LaunchDialogProps {
  initialVersion?: VersionKey;
}

export default function ArchitectLaunchDialog(props: LaunchDialogProps) {
  const deployment = useArchitectLaunchStore(state => state.window?.deployment);
  const close = useArchitectLaunchStore(state => state.close);
  if (deployment) return <ArchitectPublicationDialog {...deployment} onClose={close} />;
  return <LocalLaunchDialog {...props} />;
}

function LocalLaunchDialog({ initialVersion }: LaunchDialogProps) {
  const { t, i18n } = useAgsdlTranslation();
  const close = useArchitectLaunchStore(state => state.close);
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof loadLaunchSystems>>>();
  const systems = catalog?.systems;
  const [systemsFailed, setSystemsFailed] = useState(false);
  const [systemsRevision, setSystemsRevision] = useState(0);
  const [blueprintId, setBlueprintId] = useState(initialVersion?.blueprintId ?? "");
  const [number, setNumber] = useState(initialVersion?.number);
  const [preview, setPreview] = useState<LaunchPreview>();
  const [unavailableVersion, setUnavailableVersion] = useState<VersionKey>();
  const [confirmedFolderToken, setConfirmedFolderToken] = useState<string | null>(null);
  const [modelOverrides, setModelOverrides] = useState<LaunchModelOverrides>({});
  const [configuration, setConfiguration] = useState<LaunchConfiguration>();
  const [messageDrafts, setMessageDrafts] = useState(() => new Map<string, string>());
  const [fieldInputs, setFieldInputs] = useState(() => new Map<string, string>());
  const [openedFrom] = useState(() => useAppStore.getState().mode);
  const [name, setName] = useState<string>();
  const [openedAt] = useState(() => new Date());
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [consent, setConsent] = useState(false);
  const [revision, setRevision] = useState(0);
  const [problem, setProblem] = useState<Problem>();
  const [notice, setNotice] = useState("");
  const selected = systems?.find(system => system.id === blueprintId);
  const isUsable = (option: VersionKey) =>
    unavailableVersion?.blueprintId !== option.blueprintId || unavailableVersion.number !== option.number;
  const usable = selected?.versions.filter(isUsable) ?? [];
  const version = number === undefined ? usable[0] : usable.find(option => option.number === number);
  const versionMissing = !!systems && (!catalog?.partial || !!selected) && number !== undefined && !version;
  const versionNumber = version?.number;
  const messageKey = `${blueprintId}:${versionNumber}`;
  const message = messageDrafts.get(messageKey) ?? "";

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
    setNumber(key.number);
    setPreview(undefined);
    setChecking(false);
    setConsent(false);
    setUnavailableVersion(key);
  }, []);

  useEffect(() => {
    let active = true;
    setSystemsFailed(false);
    void loadLaunchSystems().then(value => {
      if (!active) return;
      // Nothing is preselected unless the window was opened for a version: starting the wrong system is worse than one more click.
      setCatalog(value.failed ? undefined : value);
      setSystemsFailed(value.failed);
    }, () => {
      if (!active) return;
      setCatalog(undefined);
      setSystemsFailed(true);
    });
    return () => { active = false; };
  }, [initialVersion, systemsRevision]);

  useEffect(() => {
    if (versionNumber === undefined) {
      // A catalog retry can invalidate the selection while permissions are open.
      setConsent(false);
      setPreview(undefined);
      return;
    }
    let active = true;
    void architectLaunch.prepare({ blueprintId, number: versionNumber }, configuration, modelOverrides, true).then(value => {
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
  }, [blueprintId, versionNumber, configuration, modelOverrides, revision, t, handleUnavailableArchive]);

  const current = preview?.version.blueprintId === blueprintId && preview.version.number === versionNumber ? preview : undefined;
  const folderConfirmed = !!current?.folderReuseToken && current.folderReuseToken === confirmedFolderToken;
  const missingSecrets = current?.secrets.filter(secret => !secret.stored && !secret.requestAtRun) ?? [];
  const pending = current ? current.blockers.length + missingSecrets.length + (current.folderReuseToken && !folderConfirmed ? 1 : 0) : 0;
  const fields = current?.launchFields;
  const launchValues = fields ? parseLaunchValues(fields, fieldInputs) : undefined;
  const release = fieldInputs.get("release")?.trim();
  const date = openedAt.toLocaleString(i18n.resolvedLanguage, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const suggestedName = selected && `${selected.name.slice(0, 76)} · ${(release || date).slice(0, 40)}`;
  const runName = name ?? suggestedName ?? "";
  const entryPrompt = current?.runInputSchema ? undefined : current?.entryPrompt;
  const messageMissing = !fields && !!current?.startMessageRequired && !message.trim();
  const settled = !!current && !checking && !pending;
  const ready = settled && !busy && !messageMissing && launchValues !== null;
  const choosing = !!catalog?.choices.length && !blueprintId;
  const reason = busy ? undefined : choosing ? t("agsdl.launch.chooseSystemReason")
    : versionNumber === undefined ? undefined
    : !current && problem ? t("agsdl.launch.recheckReason") : !current || checking ? t("agsdl.launch.checkingReason")
    : pending ? t("agsdl.launch.remaining", { count: pending }) : launchValues === null ? t("agsdl.launch.fields.invalidValues") : messageMissing ? t("agsdl.launch.messageRequired") : undefined;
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
    onUseAutomatic: () => changeWorkingFolder(null),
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
        configuration: current.configuration,
        expectedAutomaticWorkingFolder: current.configuration.workingFolder === null ? current.automaticWorkingFolder ?? null : null,
        startMessage: !fields && current.startMessageRequired ? composeStartMessage(entryPrompt, message) : null,
        ...(launchValues ? { launchValues } : {}),
        name: runName.trim() || suggestedName || null,
        consentToken: consent ? current.consentToken : null,
        folderReuseToken: folderConfirmed ? confirmedFolderToken : null,
        modelOverrides,
      };
      const before = operateSelectionSnapshot();
      const libraryBefore = useArchitectLibraryStore.getState();
      const { identity, source } = await architectLaunch.start(launch);
      close();
      void refreshArchiveRunAccess().catch(() => {});
      const target = { scope: { ...identity, source }, conversationId: source.owner.planId };
      // Follow a manual start, but never take over a different conversation during a slow launch.
      const app = useAppStore.getState();
      const library = useArchitectLibraryStore.getState();
      const stillInArchitect = openedFrom === "Architect" && library.draft?.id === libraryBefore.draft?.id
        && library.versionNumber === libraryBefore.versionNumber;
      const stillInOperate = openedFrom === "Implement";
      if (app.mode === openedFrom && operateSelectionSnapshot() === before && (stillInArchitect || stillInOperate)) {
        if (stillInArchitect) app.setMode("Implement");
        openWorkflowRun030(target);
        return;
      }
      notify.actionRequired(t("agsdl.launch.launched"), {
        tone: "info",
        description: [launch.name, launch.name?.startsWith(selected?.name ?? '') ? undefined : selected?.name, t("agsdl.library.version", { number: current.version.number })].filter(Boolean).join(" · "),
        actions: [{ label: t("agsdl.launch.viewRun"), onClick: () => {
          useAppStore.getState().setMode("Implement");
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
        setProblem({ ...failureText(failure, t), recheck: false });
      }
    } finally {
      setBusy(false);
    }
  };
  const proceed = () => {
    if (!ready || !current) return;
    if (!consent && current.consentToken) setConsent(true);
    else void start();
  };
  const goBack = () => {
    if (consent) setConsent(false);
    else close();
  };

  const versionLabel = version && t("agsdl.library.version", { number: version.number });
  const title = consent ? t("agsdl.launch.permissions")
    : initialVersion && selected ? t("agsdl.launch.titleNamed", { name: selected.name }) : t("agsdl.launch.title");
  const subtitle = consent ? [selected?.name, versionLabel, t("agsdl.inbox.local")].filter(Boolean).join(" · ") : undefined;
  const launchable = catalog?.choices ?? [];
  const nothingToLaunch = !!catalog && !catalog.partial && !launchable.length && !initialVersion;
  const showSystemPicker = launchable.length > 0 && (!initialVersion || !selected);
  const noVersion = !!selected && !selected.versions.length;
  const primary = t(busy ? "agsdl.launch.starting"
    : !consent && current?.consentToken ? "agsdl.launch.continue"
    : consent ? "agsdl.launch.approve"
    : openedFrom === "Architect" ? "agsdl.launch.startInOperate" : "agsdl.launch.start");
  const needsArgenticConfig = !!current?.argenticModels?.length && current.blockers.some(blocker => blocker.code === "modelUnavailable");
  const replacedModels = current && replaced.length > 0 && <div className="space-y-2">
    <p className="!m-0 text-muted-foreground">{t("agsdl.launch.replacedModels")}</p>
    {replaced.map(agent => <ModelRow key={agent} agent={agent} resolved availableModels={availableModelsForAgent(current, agent)}
      overrides={modelOverrides} disabled={busy || checking} onOverride={override} />)}
  </div>;

  const openArchitect = <Button size="sm" variant="secondary" className="!h-7 !px-3 !py-0 text-xs"
    onClick={() => { close(); useAppStore.getState().setMode("Architect"); }}>{t("agsdl.launch.openArchitect")}</Button>;

  return <ArchitectDialogShell title={title} subtitle={subtitle} locked={busy} onClose={close}
    bodyClassName="flex flex-col gap-3"
    footer={<div className="flex w-full flex-wrap items-center gap-x-3 gap-y-2">
      <span className="mr-auto basis-36 self-center text-[11px] text-muted-foreground empty:basis-0"
        role="status">{!consent && reason}</span>
      <div className="ml-auto flex shrink-0 items-stretch gap-2">
        <button type="button" disabled={busy} onClick={goBack}>
          {t(consent ? "agsdl.launch.back" : "agsdl.cancel")}
        </button>
        <button type="button" className="agsdl-action-button is-primary" disabled={!ready} title={consent ? undefined : reason} onClick={proceed}>
          {busy && <SpinnerIcon size={12} />}{primary}
        </button>
      </div>
    </div>}>
    {(systemsFailed || catalog?.partial) && !consent && <p role="alert" className="!m-0 text-destructive">
      {t(systemsFailed ? "agsdl.launch.systemsFailed" : "agsdl.launch.partialCatalog")}{" "}
      <button type="button" disabled={busy} className="agsdl-link" onClick={() => setSystemsRevision(value => value + 1)}>{t("agsdl.retry")}</button></p>}
    {!systems && !systemsFailed && <div role="status" className="space-y-2">
      <p className="!m-0 flex items-center gap-2"><SpinnerIcon size={13} />{t("agsdl.launch.checking")}</p>
      <Skeleton className="h-8" /><Skeleton className="h-16" />
    </div>}
    {nothingToLaunch && <div role="status" className="space-y-2">
      <p className="!m-0">{t("agsdl.launch.noSystems")}</p>{openArchitect}
    </div>}
    {!consent && <>
      {/* Until a system is chosen the list opens below the field, with room to read it. */}
      {showSystemPicker && <div className={`space-y-1 ${blueprintId ? "" : "min-h-52"}`}>
        <span className="block font-medium">{t("agsdl.launch.system")}</span>
        <GroupCombobox projectGroups={launchable} selectedGroupId={blueprintId || null} placeholder={t("agsdl.launch.chooseSystem")}
          ariaLabel={t("agsdl.launch.system")} inputClassName={`${comboboxClass} !h-8`}
          noneLabel={null} emptyLabel={t("agsdl.launch.noSystemMatch")} optionIcon="layout-template"
          onSelect={id => {
            if (busy || (id ?? "") === blueprintId) return;
            setBlueprintId(id ?? "");
            // A catalog retry can reveal a newer version while this form is being edited.
            const versions = systems?.find(system => system.id === id)?.versions;
            setNumber((versions?.find(isUsable) ?? versions?.[0])?.number);
            setName(undefined);
            reset();
          }} />
      </div>}
      {noVersion && <div role="status" className="space-y-2"><p className="!m-0">{t("agsdl.launch.noVersion")}</p>{openArchitect}</div>}
      {versionMissing && <div role="alert" className="space-y-1">
        <p className="!m-0 text-destructive">{t("agsdl.launch.versionMissing", { number })}</p>
        {!initialVersion && <button type="button" className="agsdl-link" onClick={() => {
          setUnavailableVersion(undefined);
          setSystemsRevision(value => value + 1);
        }}>{t("agsdl.retry")}</button>}
        {usable.length > 0 && <Select className={selectClass} aria-label={t("agsdl.launch.versionLabel")} value=""
          onChange={event => { setNumber(Number(event.target.value)); reset(); }}>
          <option value="" disabled>{t("agsdl.launch.chooseVersion")}</option>
          {usable.map(option => <option key={option.number} value={option.number}>{t("agsdl.library.version", { number: option.number })}</option>)}
        </Select>}
      </div>}
      {fields && current && <LaunchFieldsForm schema={fields} hint={current.startMessageHint} values={fieldInputs} disabled={busy}
        onChange={(key, value) => setFieldInputs(previous => new Map(previous).set(key, value))} />}
      {!fields && current?.startMessageRequired && <div className="space-y-1">
        {entryPrompt && <EntryPrompt prompt={entryPrompt} />}
        <label htmlFor="launch-start-message" className="block font-medium">{t(current.runInputSchema ? "agsdl.launch.jsonInput" : "agsdl.launch.message")}</label>
        {current.startMessageHint && <p className="!m-0 whitespace-pre-wrap break-words text-[11px] text-muted-foreground">
          {t("agsdl.launch.authorHint", { hint: current.startMessageHint })}</p>}
        <Textarea id="launch-start-message" rows={3} className="text-xs" value={message} disabled={busy}
          placeholder={current.runInputSchema ? undefined : current.startMessageHint ? undefined : t("agsdl.launch.messagePlaceholder")}
          onChange={event => {
            const value = event.currentTarget.value;
            setMessageDrafts(previous => new Map(previous).set(messageKey, value));
          }}
          onKeyDown={event => { if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { event.preventDefault(); proceed(); } }} />
      </div>}
      {version && selected && <LaunchSummary compact versions={usable} versionNumber={version.number} note={current?.note ?? version.note ?? null}
        folderControls={folderControls} checking={(!current && !problem) || checking} disabled={busy}
        onVersion={value => { setNumber(value); reset(); }}>
        <label className="block space-y-1">
          <span className="block font-medium">{t("agsdl.launch.runName")}</span>
          <Input className="!h-8 text-xs" maxLength={120} value={runName} placeholder={suggestedName} disabled={busy}
            onChange={event => setName(event.target.value)} />
        </label>
        {replacedModels}
        {!!current?.argenticModels?.length && !needsArgenticConfig && problem?.technical !== "ARGENTIC_PROVIDER_CONFIG" && argenticConfigInput}
      </LaunchSummary>}
      {version && !current && !problem && <div role="status" className="space-y-2"><Skeleton className="h-8" /></div>}
      {current && <>
        <LaunchReach preview={current} />
        {needsArgenticConfig && argenticConfigInput}
        <LaunchMcpSettings preview={current} disabled={busy || checking} onChange={setMcpSettings} />
        <LaunchChecklist preview={current} missingSecrets={missingSecrets} overrides={modelOverrides} folderConfirmed={folderConfirmed} disabled={busy} checking={checking}
          onOverride={override} onChooseFolder={() => void chooseFolder()}
          onConfirmFolder={confirmed => setConfirmedFolderToken(confirmed ? current.folderReuseToken : null)}
          onSecretSaved={secret => { setNotice(t("agsdl.launch.secretSaved", { name: secret.name })); setChecking(true); setRevision(value => value + 1); }}
          onOpenGuide={url => void openExternalUrl(url).catch(() => setProblem({ message: t("agsdl.launch.failed"), technical: "", recheck: false }))}
          onRecheck={recheck} />
        <LaunchMcpNotes preview={current} />
        <LaunchMcpDetails preview={current} />
        {notice && <p role="status" className="!m-0 text-[11px] text-muted-foreground">{notice}</p>}
      </>}
    </>}
    {consent && current && <LaunchConsent preview={current} />}
    {problem && <div role="alert" className="space-y-1 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2">
      <p className="!m-0 whitespace-pre-line break-words text-destructive">{problem.message}</p>
      {problem.technical && <details className="agsdl-details !mt-1 !border-0 !pt-0">
        <DisclosureSummary>{t("agsdl.viewer.technicalDetails")}</DisclosureSummary>
        <p className="!m-0 break-words font-mono text-[11px]">{problem.technical}</p>
      </details>}
      {problem.technical === "ARGENTIC_PROVIDER_CONFIG" && argenticConfigInput}
      {problem.recheck && <Button size="sm" variant="ghost" className="!h-7 !px-3 !py-0 text-xs" onClick={recheck}>{t("agsdl.launch.recheck")}</Button>}
    </div>}
  </ArchitectDialogShell>;
}
