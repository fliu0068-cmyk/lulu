import { weixinDir } from "../../core/src/weixin-dir.ts";
import type { WeixinExecutor, WeixinRoute, WeixinStyleEdit, WeixinStyleResult } from "./api.ts";
import { findLessons } from "./lulu-class.ts";
import { isWorkCommand, workspace } from "./lulu-workspace.ts";
import { executorIntent, manualExecutor } from "./weixin-choice.ts";
import { dispatchRecord } from "./weixin-dispatch.ts";
import { type WeixinPolicy, WeixinRead } from "./weixin-read.ts";
import { weixinStyle } from "./weixin-style.ts";
// The AgentHerd host: owns the config, the Herd, the Herder and the channel, and answers the local
// API (./api.ts). `agentherd start` and the desktop app both run one host; only one per home.

import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, posix, win32 } from "node:path";
import {
  type CatalogSource,
  chooseModel,
  DIGEST_HOUR,
  emptyModelSettings,
  FEED_SOURCES,
  type GhRun,
  Herd,
  isSubscription,
  type JsonRpcMessage,
  MAILBOX_EVERY_DEFAULT,
  MAILBOX_EVERY_MIN,
  MAILBOX_KINDS,
  type Mailbox,
  type MailboxKind,
  type MemoryStore,
  type ModelRef,
  type ModelRole,
  type ModelService,
  type ModelSettings,
  modelFor,
  modelKeyAccount,
  profileField,
  putService,
  RESIDENT_CAPS,
  type ReportFile,
  readActionChoices,
  removeService,
  runGh,
  type SecretStore,
  ToolCatalog,
  UnknownTokenError,
  type WeixinTurn,
  writeActionChoice,
} from "@agentherd/core";
import {
  actFrom,
  activityTurns,
  agentForModel,
  builtinProviders,
  complexCode,
  composeTaskPrompt,
  dreamModels,
  fallbackOrder,
  feeling,
  goalDialog,
  goalReminder,
  herderFromSettings,
  isLuluMemoryRequest,
  isSharedCommand,
  isTopic,
  LOGIN_FIELD,
  loginsFor,
  luluMemory,
  MemoryModelChain,
  MemoryWorker,
  memoryModels,
  modelChoices,
  modelLaunchFor,
  openLuluHost,
  PI_MODEL_ENV,
  piModelEnv,
  placeModels,
  readSharedLink,
  requestStream,
  resolveModel,
  serviceKey,
  serviceReady,
  sharedStyle,
  sourceConfig,
  styleHint,
  subscriptionProviders,
  TIERS,
  type TierPlacement,
  taskChecklist,
  testModel,
  topicUsesModel,
  validateDreamReply,
} from "@agentherd/herder";
import type { AgentProfile, Channel, Locale, Mode, SetupUI } from "@agentherd/protocol";
import { DEFAULT_LOCALE } from "@agentherd/protocol";
import { redact } from "@agentherd/rules";
import QRCode from "qrcode";
import { Agents } from "./agents.ts";
import { writeAntigravitySettings } from "./antigravity-home.ts";
import type {
  ActionChoice,
  AgentCheck,
  AgentView,
  AppsView,
  ConnectionActionView,
  ConnectionRef,
  DanjuanTest,
  DanjuanView,
  DingTalkView,
  DocChange,
  DocEdit,
  DocEntry,
  DocProblem,
  DocsTree,
  DocView,
  FeedSource,
  FeedView,
  FoundServicesView,
  HerderActivityView,
  HerderContextSame,
  HerderContextTextTarget,
  HerderContextView,
  HerderMessageView,
  HostApi,
  HostEvent,
  HostStatus,
  ItemSummary,
  LarkLogin,
  LarkView,
  Letter,
  LoginView,
  MailboxDraft,
  MailboxLetterView,
  MailboxSource,
  MailboxSourcePatch,
  MailboxSourceView,
  MailboxView,
  MemoryView,
  ModelProbe,
  ModelsView,
  ModelTest,
  ModelTiersView,
  OutsideActionView,
  OwnerProfile,
  PetFigure,
  PetOnTop,
  PetSettings,
  PetView,
  PluginCatalogEntry,
  PluginPatch,
  PluginPreview,
  PluginView,
  ProbeTarget,
  ProfileFieldName,
  ProviderView,
  SettingsPatch,
  SetupState,
  SocialKind,
  SocialLoginCode,
  SocialPlatform,
  SocialTest,
  SocialView,
  SubscriptionView,
  TasksView,
  Tier,
  TranscriptView,
  WatchView,
  WecomView,
  WeixinReadRequest,
  WeixinReadResult,
  WestockTest,
  WestockView,
} from "./api.ts";
import {
  DEFAULT_HERDER_WINDOW,
  DEFAULT_PET,
  HERDER_WINDOWS,
  isPetShortcut,
  localDate,
  localQuestion,
  PET_FIGURES,
  PET_ON_TOP,
  PROFILE_FIELD_NAMES,
  PROFILE_VALUE_MAX,
  QUIET_HOURS,
  taskBrief,
} from "./api.ts";
import { Apps, newComposioUserId } from "./apps.ts";
import type { AgentDef, Fetchers } from "./catalog.ts";
import { withClaudeHome } from "./claude-home.ts";
import { withCodexHome } from "./codex-home.ts";
import { type CliConfig, readConfig, secretFile, writeConfig } from "./config.ts";
import { larkActions, toolActions } from "./connection-actions.ts";
import { Danjuan, type DanjuanBrowser } from "./danjuan.ts";
import { DingTalkAccount } from "./dingtalk-account.ts";
import { type DingTalkCliPort, dingtalkCli } from "./dingtalk-cli.ts";
import { dingtalkCapabilities, dingtalkTools } from "./dingtalk-tools.ts";
import { DocHold } from "./doc-hold.ts";
import { DOC_FILE_DESC, Docs, docReadyText } from "./docs.ts";
import { LocalEmbedder } from "./embedder.ts";
import { FEED_NAMES, Feeds } from "./feeds.ts";
import {
  foldText,
  herderContextText,
  herderContextView,
  herderMessages,
} from "./herder-context-view.ts";
import {
  alreadyAdded,
  type FoundScan,
  findServices,
  foundMark,
  keyHint,
  serviceIdFor,
} from "./key-finder.ts";
import { Lark } from "./lark.ts";
import { LOCAL, LocalChannel, withLocalBinding } from "./local-channel.ts";
import { mailboxCheck, type ScriptRun } from "./mailbox-sources.ts";
import { mcpServerFor } from "./mcp-socket.ts";
import { LoginRun } from "./model-logins.ts";
import { PET_CARDS_MAX, PET_HISTORY_MAX, PetFeed, petConversation } from "./pet.ts";
import { droppedFiles } from "./pet-drop.ts";
import { pdfLookup } from "./pet-pdf.ts";
import type { McpClient } from "./plugin-mcp.ts";
import { PluginStore, type RunningServer } from "./plugins.ts";
import { probeModels } from "./probe.ts";
import { availableProfiles, piProfile } from "./profiles.ts";
import { withSystemProxy } from "./proxy.ts";
import { RuntimeStore } from "./runtimes.ts";
import { combineApps, Socials } from "./socials.ts";
import { type VerifyOptions, verifyProfile } from "./verify.ts";
import { deleteWatch, pauseWatch, watchViews } from "./watches.ts";
import { WecomAccount, type WecomCliPort } from "./wecom-account.ts";
import { WecomCli } from "./wecom-cli.ts";
import { Westock, type WestockRun } from "./westock.ts";

export const HOST_VERSION = "0.0.0";

/** Deleted memory entries the 记忆 page offers to restore. */
const MEMORY_DELETED_SHOWN = 20;

/**
 * An agent that could not start a task (Codex killed on this Mac) sits out new tasks this long, so
 * each new task does not try it again and post another 「换成 Pi」 card.
 */
export const AGENT_DOWN_MS = 30 * 60_000;

export interface HostOptions {
  localDefault?: boolean;
  home: string;
  /** Run background memory jobs. Off in tests. */
  memoryJobs?: boolean;
  userHome?: string;
  /** Model keys (and anything else under account names). */
  secrets: SecretStore;
  /** Builds the chat channel. The desktop app and the CLI pass the Feishu channel. */
  createChannel: (locale: Locale) => Channel;
  /** The paired Lulu profile uses a real Channel in place of the local transport. */
  createWeixin?: (overBudget: () => boolean) => Channel & {
    progress: NonNullable<import("@agentherd/core").HerdOptions["toolProgress"]>;
  };
  env?: Record<string, string>;
  /** Also offer the mock profile with this script. */
  script?: string;
  /** Profiles override (tests). Default: availableProfiles(). */
  profiles?: () => AgentProfile[];
  log?: (line: string) => void;
  /** The agents that ship with the app (ADR 0067), in RuntimeStore layout. */
  agentsDir?: string;
  /** Agent copies an older app downloaded. Default: <home>/runtimes. */
  runtimes?: RuntimeStore;
  /** Agent definitions (tests). Default: catalog.ts. */
  catalog?: AgentDef[];
  /** Release lookups for agents downloaded on request (tests). Default: catalog.ts. */
  fetchers?: Fetchers;
  /** HTTP for probeModels (tests). Default: global fetch. */
  fetch?: typeof fetch;
  /** Plugins (ADR 0094): how a downloaded .tar.gz is unpacked and how a server is reached; tests fake them. */
  pluginExtract?: (file: string, dir: string) => Promise<void>;
  pluginClient?: (server: RunningServer) => McpClient;
  /** WeCom auth and office commands (tests replace the CLI). */
  wecomCli?: WecomCliPort;
  /** DingTalk auth and office commands (tests replace the pinned CLI). */
  dingTalkCli?: DingTalkCliPort;
  /** Runs `gh` for following pull requests tasks open (tests replace it). */
  gh?: GhRun;
  /** Runs mailbox scripts; tests pass a fake (ADR 0099). */
  mailboxScript?: ScriptRun;
  /** How often the mailbox looks for due sources; tests make it short. */
  mailboxTickMs?: number;
  target?: string;
  exists?: (path: string) => boolean;
  /** Options for verifyAgent (tests). */
  verify?: VerifyOptions;
  /** The MCP socket agents reach the gateway on (mcp-socket.ts). Without it, agents get none. */
  mcpSocket?: string;
  /** Command runner for checking the `westock` CLI binary (tests). */
  westockRun?: WestockRun;
  /** Interactive/headless browser driver for 雪球基金 (tests). */
  danjuanBrowser?: DanjuanBrowser;
}

/** Turns 主管 › 行动记录 shows by default. */
/** The catalog source behind each connection a drawer asks about (ADR 0114). */
const CONNECTION_SOURCES: Readonly<
  Record<Exclude<ConnectionRef["kind"], "lark" | "social"> | SocialPlatform, string>
> = {
  xiaohongshu: "小红书",
  zhihu: "知乎",
  feeds: "资讯",
  westock: "自选股",
  danjuan: "雪球",
  plugin: "插件",
  wecom: "企业微信",
  dingtalk: "钉钉",
  composio: "Composio",
};

const HERDER_ACTIVITY_TURNS = 200;
/** Herder audit rows looked at for incidents. */
const HERDER_INCIDENTS_MAX = 2000;
/** Herder audit kinds the turns already show. */
const HERDER_ROUTINE = new Set(["herder.turn", "herder.tool", "herder.answer"]);

/** The JSON-RPC method Pi's login extension calls (packages/pi-acp/extension/login.ts). */
const MODEL_AUTH_METHOD = "agentherd/modelAuth";
const PI_AUTH_SOCKET_ENV = "AGENTHERD_PI_AUTH_SOCKET";
const PI_AUTH_TOKEN_ENV = "AGENTHERD_PI_AUTH_TOKEN";

// Structured starts must go through weixinDispatch. Socket clients cannot forge a symbol.
const verifiedRoute = Symbol("weixinDispatch");
// A revision compares a selection with the current local configuration. It grants no authority.
const selectionKey = randomBytes(32);

export class Host implements HostApi {
  private readonly opts: HostOptions;
  private shared?: {
    host: ReturnType<typeof openLuluHost>;
    access: ReturnType<ReturnType<typeof openLuluHost>["bind"]>;
    session: string;
  };
  private readonly listeners = new Set<(event: HostEvent) => void>();
  private herd: Herd | undefined;
  private toolCatalog: ToolCatalog | undefined;
  /** The 上下文 tab as last built, by its key (ADR 0095). */
  private contextView: HerderContextView | undefined;
  /** Background memory jobs of the running herd (ADR 0038). */
  private memoryWorker: MemoryWorker | undefined;
  /** Local vector model for memory search, made once and kept across herd restarts. */
  private embedder: LocalEmbedder | undefined;
  private connected = false;
  private channelError: string | undefined;
  private herderReason: string | undefined;
  private herderRef: string | undefined;
  /** The running or last subscription sign-in (ADR 0068). */
  private loginRun: LoginRun | undefined;
  /** What other apps on this computer hold (ADR 0107); read on first ask and by the 探测 button. */
  private found: { scan: FoundScan; at: string } | undefined;
  /** Socket tokens Pi uses to ask for a subscription token, by the service they may ask for. */
  private readonly modelGrants = new Map<string, string>();
  private readonly modelChecks = new Map<
    string,
    { result: { ok: true } | { ok: false; message: string }; until: number }
  >();
  private setup: SetupState = { phase: "idle" };
  private setupRun = 0;
  private profileList: AgentProfile[] = [];
  /** Agents sitting out new tasks after failing to start one, until this time. */
  private readonly agentDownUntil = new Map<string, number>();
  private stopped = false;

  private readonly agentList: Agents;
  private readonly appList: Apps;
  /** 小红书 and 知乎 (ADR 0058). */
  private readonly socialList: Socials;
  /** 飞书 through lark-cli, and the news sources (ADR 0059). */
  private readonly larkCli: Lark;
  private readonly feedList: Feeds;
  /** 腾讯自选股 live quotes + official westock CLI (ADR 0076). */
  private readonly westockCli: Westock;
  /** 雪球基金 (Danjuan Funds) local browser session & holdings (ADR 0077). */
  private readonly danjuanCli: Danjuan;
  /** What the desktop pet sees of the chat (ADR 0070). */
  private readonly petFeed: PetFeed;
  /** Installed plugins (ADR 0094). */
  private readonly pluginList: PluginStore;
  /** Articles in ~/.agentherd/docs (ADR 0108). */
  private readonly docList: Docs;
  /** Finished articles waiting for the report of the task that may have written them (ADR 0108). */
  private readonly docHold = new DocHold({
    busy: () => this.herd?.busy() === true,
    tell: (docs) => void this.tellDocs(docs),
  });
  private readonly wecomApps: WecomAccount;
  private readonly dingTalkAccount: DingTalkAccount | undefined;
  /** The Herder's guess at the owner's next message, and when it came (ADR 0084). */
  private petSuggestion: { text: string; at: string } | undefined;

  constructor(opts: HostOptions) {
    this.opts = opts;
    this.agentList = new Agents({
      ...(opts.agentsDir === undefined ? {} : { bundled: new RuntimeStore(opts.agentsDir) }),
      downloaded: opts.runtimes ?? new RuntimeStore(join(opts.home, "runtimes")),
      ...(opts.env === undefined ? {} : { env: { ...process.env, ...opts.env } }),
      ...(opts.catalog === undefined ? {} : { catalog: opts.catalog }),
      ...(opts.exists === undefined ? {} : { exists: opts.exists }),
      ...(opts.fetchers === undefined ? {} : { fetchers: opts.fetchers }),
      ...(opts.target === undefined ? {} : { target: opts.target }),
      ...(opts.userHome === undefined ? {} : { userHome: opts.userHome }),
      onChange: () => this.agentsChanged(),
      log: (line) => this.log(line),
    });
    this.appList = new Apps({
      secrets: opts.secrets,
      userId: () => this.composioUserId(),
      emit: (data) => this.emit({ topic: "apps", data }),
      log: (line) => this.log(line),
    });
    this.petFeed = new PetFeed({
      changed: () => this.emit({ topic: "pet", data: this.pet() }),
      echo: (text) =>
        (this.config().locale ?? DEFAULT_LOCALE) === "en"
          ? `(said to the desktop pet) ${text}`
          : `（在桌宠里说）${text}`,
      keep: (ref, view) =>
        this.herd?.store.putOwnerCard(ref, view, view.kind === "report" ? view.taskId : undefined),
    });
    this.socialList = new Socials({
      home: opts.home,
      changed: () => this.socialsChanged(),
      log: (line) => this.log(line),
      watch: (platform) => this.socialWatch(platform),
    });
    this.larkCli = new Lark({
      changed: () => this.emit({ topic: "lark", data: this.larkCli.current() }),
      log: (line) => this.log(line),
      qr: (url) => QRCode.toDataURL(url, { width: 320, margin: 1 }),
      app: async () => {
        const data = this.config().channel?.data;
        if (data?.appId === undefined) return undefined;
        const secret = secretFile(this.opts.home).get(`feishu:${data.appId}`);
        if (secret === undefined) return undefined;
        return { appId: data.appId, secret, brand: data.brand ?? "feishu" };
      },
    });
    this.feedList = new Feeds({ home: opts.home, off: () => this.config().feedsOff ?? [] });
    this.pluginList = new PluginStore({
      home: opts.home,
      secrets: opts.secrets,
      config: () => this.config(),
      save: (change) => writeConfig(this.opts.home, change(this.config())),
      changed: () => this.emit({ topic: "plugins", data: this.plugins() }),
      env: () => this.toolEnv(),
      ...(opts.fetch === undefined ? {} : { fetchFn: opts.fetch }),
      ...(opts.pluginExtract === undefined ? {} : { extract: opts.pluginExtract }),
      ...(opts.pluginClient === undefined ? {} : { client: opts.pluginClient }),
      log: (line) => this.log(line),
    });
    this.docList = new Docs({
      home: opts.home,
      pinned: () => this.config().docsPinned ?? [],
      setPinned: (ids) => writeConfig(this.opts.home, { ...this.config(), docsPinned: ids }),
      changed: () => this.emit({ topic: "docs", data: this.docList.tree() }),
      finished: (docs) => this.docHold.finished(docs),
      log: (line) => this.log(line),
    });
    this.wecomApps = new WecomAccount(opts.wecomCli ?? new WecomCli(join(opts.home, "wecom-cli")));
    const dws = opts.env?.AGENTHERD_DWS ?? process.env.AGENTHERD_DWS;
    const cli =
      opts.dingTalkCli ??
      (dws !== undefined && isAbsolute(dws) && existsSync(dws)
        ? dingtalkCli({ executable: dws, stateDir: join(opts.home, "dingtalk-dws") })
        : undefined);
    this.dingTalkAccount = cli === undefined ? undefined : new DingTalkAccount(cli);
    this.westockCli = new Westock({
      home: opts.home,
      enabled: () => !(this.config().westockOff ?? false),
      ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
      ...(opts.westockRun === undefined ? {} : { run: opts.westockRun }),
      ...(opts.exists === undefined ? {} : { exists: opts.exists }),
      ...(opts.target === undefined ? {} : { target: opts.target }),
      ...(opts.env === undefined ? {} : { env: opts.env }),
      changed: () => {
        this.emit({ topic: "westock", data: this.westockCli.current() });
        if (this.herd !== undefined) {
          this.profileList = this.buildProfiles();
          this.herd.setProfiles(this.herdProfiles());
        }
      },
      log: (line) => this.log(line),
    });
    this.danjuanCli = new Danjuan({
      home: opts.home,
      settings: () => this.config().danjuan ?? {},
      save: (patch) => {
        const cur = this.config();
        writeConfig(this.opts.home, {
          ...cur,
          danjuan: { ...cur.danjuan, ...patch },
        });
      },
      changed: () => this.emit({ topic: "danjuan", data: this.danjuanCli.current() }),
      ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
      ...(opts.danjuanBrowser === undefined ? {} : { browser: opts.danjuanBrowser }),
      log: (line) => this.log(line),
    });
  }

  lark(): Promise<LarkView> {
    return this.larkCli.check();
  }

  connectLark(): Promise<LarkLogin> {
    return this.larkCli.connect();
  }

  async testLark(): Promise<{ ok: boolean; message: string; lark: LarkView }> {
    const found = await this.larkCli.test();
    return { ...found, lark: this.larkCli.current() };
  }

  logoutLark(): Promise<LarkView> {
    return this.larkCli.logout().then(() => this.larkCli.current());
  }

  grantLark(domains: string[]): Promise<LarkLogin> {
    return this.larkCli.grant(domains);
  }

  /** A connection's actions and whether each asks first (ADR 0114); empty when it is off. */
  async connectionActions(ref: ConnectionRef): Promise<ConnectionActionView[]> {
    const choices = this.actionChoicesShown();
    if (ref.kind === "lark") {
      const view = this.larkCli.current();
      return view.state === "ready" ? larkActions(view.granted ?? [], choices) : [];
    }
    const name = CONNECTION_SOURCES[ref.kind === "social" ? ref.platform : ref.kind];
    const apps = this.catalogSources()
      .find((s) => s.connection === name)
      ?.tools?.();
    if (ref.kind === "plugin") {
      return toolActions(apps, choices, (toolkit) => toolkit === `plugin:${ref.id}`);
    }
    if (ref.kind === "composio") {
      const slug = ref.slug.toLowerCase();
      return toolActions(apps, choices, (toolkit) => toolkit.toLowerCase() === slug);
    }
    return toolActions(apps, choices);
  }

  /** Sets one action to ask or run; null goes back to the standard (ADR 0114). */
  setActionChoice(key: string, choice: ActionChoice | null): void {
    const store = this.herd?.store;
    if (store === undefined) throw new Error("Lulu has not started yet");
    writeActionChoice(store, key, choice);
    this.log(`[connections] ${key} → ${choice ?? "standard"}`);
  }

  /**
   * The owner's choices for a drawer. A record that cannot be read shows as no choices; the
   * pipeline asks about every connection action until the owner sets one again.
   */
  private actionChoicesShown(): Record<string, ActionChoice> {
    const store = this.herd?.store;
    if (store === undefined) return {};
    try {
      return readActionChoices(store);
    } catch {
      return {};
    }
  }

  feeds(): FeedView[] {
    return FEED_SOURCES.map((source) => ({
      source,
      name: FEED_NAMES[source],
      on: this.feedList.on(source),
    }));
  }

  setFeed(source: FeedSource, on: boolean): FeedView[] {
    if (!FEED_SOURCES.includes(source)) throw new Error(`no news source ${source}`);
    const off = new Set(this.config().feedsOff ?? []);
    if (on) off.delete(source);
    else off.add(source);
    writeConfig(this.opts.home, { ...this.config(), feedsOff: [...off] });
    return this.feeds();
  }

  westock(): Promise<WestockView> {
    return this.westockCli.check();
  }

  setWestockEnabled(on: boolean): Promise<WestockView> {
    writeConfig(this.opts.home, { ...this.config(), westockOff: !on });
    return Promise.resolve(this.westockCli.syncEnabled());
  }

  installWestock(): Promise<WestockView> {
    return this.westockCli.install();
  }

  removeWestock(): Promise<WestockView> {
    return this.westockCli.remove();
  }

  testWestock(query?: string): Promise<WestockTest> {
    return this.westockCli.test(query);
  }

  danjuan(): Promise<DanjuanView> {
    return this.danjuanCli.check();
  }

  connectDanjuan(accepted: boolean): Promise<DanjuanView> {
    return this.danjuanCli.connect(accepted);
  }

  cancelDanjuanLogin(): Promise<DanjuanView> {
    return this.danjuanCli.cancelLogin();
  }

  testDanjuan(): Promise<DanjuanTest> {
    return this.danjuanCli.test();
  }

  logoutDanjuan(): Promise<DanjuanView> {
    return this.danjuanCli.logout();
  }

  // ------------------------------------------------------------ documents (ADR 0108)

  /**
   * An agent finished an article: the owner hears it in the Herder's conversation (ADR 0108).
   * While a task may still report it, it waits: the report shows it, so it is told once.
   */
  private async tellDocs(docs: DocEntry[]): Promise<void> {
    for (const doc of docs) {
      try {
        await this.herd?.tell(docReadyText(doc, this.docList.pathOf(doc.id)));
      } catch (err) {
        this.log(`[docs] could not tell about ${doc.id}: ${(err as Error).message}`);
      }
    }
  }

  /** The finished articles a task's report names: shown on the report, not told apart (ADR 0108). */
  private reportFiles(text: string): ReportFile[] {
    const docs = this.docList.named(text);
    this.docHold.shown(docs.map((d) => d.id));
    return docs.map((doc) => ({
      path: this.docList.pathOf(doc.id),
      title: doc.title,
      desc: DOC_FILE_DESC,
    }));
  }

  docs(): DocsTree {
    return this.docList.tree();
  }

  doc(id: string): DocView {
    return this.docList.doc(id);
  }

  checkDoc(id: string): DocProblem[] {
    return this.docList.check(id);
  }

  createDoc(folder: string, title: string): DocChange {
    const id = this.docList.createDoc(folder, title);
    return { id, tree: this.docList.tree() };
  }

  createDocFolder(parent: string, name: string): DocChange {
    const id = this.docList.createFolder(parent, name);
    return { id, tree: this.docList.tree() };
  }

  renameDoc(id: string, name: string): DocChange {
    const next = this.docList.rename(id, name);
    return { id: next, tree: this.docList.tree() };
  }

  moveDoc(id: string, folder: string): DocChange {
    const next = this.docList.move(id, folder);
    return { id: next, tree: this.docList.tree() };
  }

  saveDoc(id: string, change: DocEdit): DocView {
    return this.docList.save(id, change);
  }

  removeDoc(id: string): DocsTree {
    this.docList.remove(id);
    return this.docList.tree();
  }

  pinDoc(id: string, on: boolean): DocsTree {
    this.docList.pin(id, on);
    return this.docList.tree();
  }

  /** What every new task is told about this Mac's tools (ADR 0059). */
  private toolNotes(): string[] {
    const notes: string[] = [];
    const lark = this.larkCli.note();
    if (lark !== undefined) notes.push(lark);
    const westock = this.westockCli.note();
    if (westock !== undefined) notes.push(westock);
    const danjuan = this.danjuanCli.note();
    if (danjuan !== undefined) notes.push(danjuan);
    const plugins = this.pluginList.note();
    if (plugins !== undefined) notes.push(plugins);
    notes.push(this.docList.note());
    const vault = this.config().obsidianVault;
    if (vault !== undefined && vault !== "") {
      notes.push(
        `Obsidian: the owner's vault is ${vault} (Markdown files; keep its folders, front matter and [[links]] style). Write notes there only when the owner asks for a note.`,
      );
    }
    return notes;
  }

  /**
   * The connections the owner can turn on, each with the tools it publishes now
   * (docs/spec/09-agent-tools.md §1b, ADR 0110). A connection that is off answers undefined, so
   * the catalog holds only what is open.
   */
  private catalogSources(): CatalogSource[] {
    return [
      { connection: "小红书", tools: () => this.socialList.toolsOf("xiaohongshu") },
      { connection: "知乎", tools: () => this.socialList.toolsOf("zhihu") },
      { connection: "资讯", tools: () => this.feedList.tools() },
      {
        connection: "自选股",
        tools: () => (this.westockCli.current().enabled ? this.westockCli.tools() : undefined),
      },
      {
        connection: "雪球",
        tools: () =>
          this.danjuanCli.enabled() && this.danjuanCli.ready()
            ? this.danjuanCli.tools()
            : undefined,
      },
      {
        connection: "插件",
        tools: () => this.pluginList.tools(),
        skills: () =>
          this.pluginList.skills().map((s) => ({
            name: s.name,
            description: s.description,
            toolkit: `plugin:${s.plugin}`,
            path: s.path,
          })),
      },
      { connection: "企业微信", tools: () => this.wecomApps.apps() },
      ...(this.dingTalkAccount === undefined
        ? []
        : [
            {
              connection: "钉钉",
              tools: () => dingtalkTools(this.dingTalkAccount as DingTalkAccount),
            },
          ]),
      { connection: "Composio", tools: () => this.appList.appTools() },
      { tools: () => this.docList.tools() },
    ];
  }

  /** The one catalog of every tool, read by the task gateway and the Herder alike (ADR 0110). */
  private catalog(): ToolCatalog {
    this.toolCatalog ??= new ToolCatalog(this.catalogSources(), {
      notes: () => this.toolNotes(),
    });
    return this.toolCatalog;
  }

  /**
   * Turns one connection on, as 应用连接 does (ADR 0110). Resolves with a line for the owner; the
   * sign-in step (a QR code, a pasted key) stays theirs.
   */
  async openConnection(name: string, app?: string): Promise<string> {
    switch (name) {
      case "资讯":
        for (const source of FEED_SOURCES) this.setFeed(source, true);
        return "资讯 已打开";
      case "自选股":
        await this.installWestock();
        await this.setWestockEnabled(true);
        return "自选股 已打开";
      case "雪球": {
        const view = await this.connectDanjuan(true);
        return `雪球基金: ${view.state}`;
      }
      case "小红书":
      case "知乎": {
        const platform: SocialPlatform = name === "小红书" ? "xiaohongshu" : "zhihu";
        await this.enableSocial(platform, true);
        const code = await this.socialLoginCode(platform);
        return code.signedIn
          ? `${name} 已连接`
          : `${name} 已打开，还要扫码：在「应用连接 → ${name}」里扫码完成登录`;
      }
      case "企业微信":
        await this.startWecomLogin();
        return "企业微信：已开始登录，请到「应用连接 → 企业微信」扫码";
      case "钉钉":
        await this.startDingTalkLogin();
        return "钉钉：已开始登录，请到「应用连接 → 钉钉」扫码";
      case "飞书":
        await this.connectLark();
        return "飞书：已开始登录，请到「应用连接 → 飞书」扫码";
      case "Composio": {
        if (app === undefined || app === "") {
          throw new Error("Composio 要先说清是哪个应用（app），例如 gmail");
        }
        const { url } = await this.connectApp(app);
        return `Composio 的 ${app}：请打开这个链接完成授权 ${url}`;
      }
      default:
        throw new Error(`没有叫「${name}」的连接`);
    }
  }

  private socialsChanged(): void {
    // A platform that just signed in is looked at now, not at its next turn (ADR 0100).
    const box = this.herd?.mailbox;
    for (const s of box?.list() ?? []) {
      if (s.kind === "social" && !s.paused && !s.started) {
        void box?.runNow(s.id).catch(() => {});
      }
    }
    this.emit({ topic: "socials", data: this.socials() });
  }

  /** What reaches the Herder from a platform: mentions while its social source looks (ADR 0100). */
  private socialWatch(platform: SocialPlatform): Record<SocialKind, boolean> | undefined {
    const box = this.herd?.mailbox;
    if (box === undefined) return undefined;
    const on = box.list().some((s) => this.isSocialSource(s, platform) && !s.paused);
    return { mentions: on, likes: false, follows: false };
  }

  private isSocialSource(s: MailboxSource, platform: SocialPlatform): boolean {
    return s.kind === "social" && s.config.platform === platform;
  }

  /** Turns a platform's comments and @ on or off: its social source in the mailbox (ADR 0100). */
  private setSocialMentions(platform: SocialPlatform, on: boolean, addMissing: boolean): void {
    const box = this.herd?.mailbox;
    if (box === undefined) return;
    const found = box.list().filter((s) => this.isSocialSource(s, platform));
    if (found.length === 0) {
      if (!on || !addMissing) return;
      const name = this.socialList.views().find((v) => v.platform === platform)?.name ?? platform;
      box.add({
        kind: "social",
        name: `${name}的评论和@`,
        note: "有人评论或 @ 我就告诉我",
        config: { platform },
        by: "owner",
      });
    } else {
      for (const s of found) if (s.paused === on) box.set(s.id, { paused: !on });
    }
    this.emit({ topic: "mailbox", data: this.mailbox() });
  }

  // ---- Plugins (ADR 0094) ----

  pluginCatalog(): Promise<PluginCatalogEntry[]> {
    return this.pluginList.catalog();
  }

  plugins(): PluginView[] {
    return this.pluginList.views();
  }

  previewPlugin(source: string): Promise<PluginPreview> {
    return this.pluginList.preview(source);
  }

  installPlugin(source: string, keys: Record<string, string> = {}): Promise<PluginView[]> {
    return this.pluginList.install(source, keys);
  }

  setPlugin(id: string, patch: PluginPatch): Promise<PluginView[]> {
    return this.pluginList.set(id, patch);
  }

  removePlugin(id: string): Promise<PluginView[]> {
    return this.pluginList.remove(id);
  }

  async wecom(): Promise<WecomView> {
    return this.wecomApps.view();
  }

  startWecomLogin(): Promise<WecomView> {
    return this.wecomApps.startLogin();
  }

  cancelWecomLogin(): Promise<WecomView> {
    return this.wecomApps.cancelLogin();
  }

  disconnectWecom(): Promise<WecomView> {
    return this.wecomApps.disconnect();
  }

  private async dingTalkView(view?: Promise<DingTalkView>): Promise<DingTalkView> {
    const state = await view;
    if (state === undefined) return { state: "unavailable", capabilities: [] };
    return state.state === "connected" ? { ...state, capabilities: dingtalkCapabilities() } : state;
  }

  dingtalk(): Promise<DingTalkView> {
    return this.dingTalkView(this.dingTalkAccount?.view());
  }

  startDingTalkLogin(): Promise<DingTalkView> {
    return this.dingTalkView(this.dingTalkAccount?.startLogin());
  }

  cancelDingTalkLogin(): Promise<DingTalkView> {
    return this.dingTalkView(this.dingTalkAccount?.cancelLogin());
  }

  disconnectDingTalk(): Promise<DingTalkView> {
    return this.dingTalkView(this.dingTalkAccount?.disconnect());
  }

  mailbox(): MailboxView {
    return mailboxView(this.herd?.mailbox, this.mailboxDigestHour());
  }

  async mailboxAdd(draft: MailboxDraft): Promise<MailboxView> {
    const act = actFrom(draft.kind, draft.act, undefined);
    this.needMailbox().add({
      kind: draft.kind,
      name: draft.name,
      note: draft.note ?? "",
      config: sourceConfig(draft.kind, draft),
      by: "owner",
      ...(draft.everyMinutes === undefined || draft.kind === "timer"
        ? {}
        : { everyMinutes: draft.everyMinutes }),
      ...(act === undefined ? {} : { act }),
    });
    return this.mailbox();
  }

  async mailboxSet(id: string, patch: MailboxSourcePatch): Promise<MailboxView> {
    const box = this.needMailbox();
    const source = box.list().find((s) => s.id === id);
    if (source === undefined) throw new Error(`no source ${id}`);
    const act =
      patch.act === undefined && patch.trial === undefined
        ? undefined
        : actFrom(source.kind, patch.act, patch.trial, source.act);
    box.set(id, {
      ...(patch.name === undefined ? {} : { name: patch.name }),
      ...(patch.note === undefined ? {} : { note: patch.note }),
      ...(patch.everyMinutes === undefined ? {} : { everyMinutes: patch.everyMinutes }),
      ...(patch.paused === undefined ? {} : { paused: patch.paused }),
      ...(patch.fields === undefined ? {} : { config: sourceConfig(source.kind, patch.fields) }),
      ...(act === undefined ? {} : { act }),
    });
    return this.mailbox();
  }

  async mailboxRemove(id: string): Promise<MailboxView> {
    this.needMailbox().remove(id);
    return this.mailbox();
  }

  async mailboxRun(id: string): Promise<MailboxView> {
    await this.needMailbox().runNow(id);
    return this.mailbox();
  }

  mailboxTry(draft: MailboxDraft): Promise<Letter[]> {
    return this.needMailbox().tryOut({
      kind: draft.kind,
      name: draft.name,
      note: draft.note ?? "",
      config: sourceConfig(draft.kind, draft),
    });
  }

  private needMailbox(): Mailbox {
    const box = this.herd?.mailbox;
    if (box === undefined) throw new Error("Lulu is not running yet");
    return box;
  }

  socials(): SocialView[] {
    return this.socialList.views();
  }

  async enableSocial(platform: SocialPlatform, accepted: boolean): Promise<SocialView[]> {
    await this.socialList.enable(platform, accepted);
    // Comments and @ are told by default (ADR 0058), now as a mailbox source (ADR 0100).
    this.setSocialMentions(platform, true, true);
    return this.socials();
  }

  async disableSocial(platform: SocialPlatform): Promise<SocialView[]> {
    this.socialList.disable(platform);
    return this.socials();
  }

  socialLoginCode(platform: SocialPlatform): Promise<SocialLoginCode> {
    return this.socialList.loginCode(platform);
  }

  async socialLogout(platform: SocialPlatform): Promise<SocialView[]> {
    await this.socialList.logout(platform);
    return this.socials();
  }

  async testSocial(platform: SocialPlatform): Promise<SocialTest> {
    const found = await this.socialList.test(platform);
    return { ...found, socials: this.socials() };
  }

  setSocialWatch(platform: SocialPlatform, kind: SocialKind, on: boolean): SocialView[] {
    if (this.herd?.mailbox === undefined) {
      throw new Error("Lulu is not running; check your message channel");
    }
    if (kind !== "mentions") throw new Error("only comments and @ are told");
    this.setSocialMentions(platform, on, true);
    return this.socials();
  }

  watches(): WatchView[] {
    const herd = this.herd;
    if (herd === undefined) return [];
    return watchViews(herd);
  }

  setWatchPaused(id: string, paused: boolean): WatchView[] {
    const herd = this.herd;
    if (herd === undefined) throw new Error("Lulu is not running; check your message channel");
    pauseWatch(herd, id, paused);
    return this.watches();
  }

  removeWatch(id: string): WatchView[] {
    const herd = this.herd;
    if (herd === undefined) throw new Error("Lulu is not running; check your message channel");
    deleteWatch(herd, id);
    return this.watches();
  }

  /** This AgentHerd's Composio user id, made the first time it is needed. */
  private composioUserId(): string {
    const config = this.config();
    const known = config.apps?.composioUserId;
    if (known !== undefined) return known;
    const id = newComposioUserId();
    writeConfig(this.opts.home, { ...config, apps: { ...config.apps, composioUserId: id } });
    return id;
  }

  apps(search?: string): Promise<AppsView> {
    return this.appList.view(search);
  }

  setComposioKey(key: string): Promise<AppsView> {
    return this.appList.setKey(key);
  }

  connectApp(slug: string): Promise<{ url: string }> {
    return this.appList.connect(slug);
  }

  disconnectApp(slug: string): Promise<AppsView> {
    return this.appList.disconnect(slug);
  }

  onEvent(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: HostEvent): void {
    for (const l of this.listeners) l(event);
  }

  private log(line: string): void {
    this.opts.log?.(line);
  }

  private config(): CliConfig {
    return readConfig(this.opts.home);
  }

  private settings(): ModelSettings {
    return this.config().models ?? emptyModelSettings();
  }

  private saveSettings(models: ModelSettings): void {
    writeConfig(this.opts.home, { ...this.config(), models });
  }

  /** Starts following tasks if a channel is bound. */
  async start(): Promise<void> {
    if (this.opts.localDefault) {
      const config = this.config();
      if (!config.channel) writeConfig(this.opts.home, withLocalBinding(config));
    }
    void this.appList.load();
    if (this.opts.mcpSocket !== undefined) void this.wecomApps.restore();
    this.socialList.start();
    try {
      this.docList.start();
    } catch (err) {
      this.log(`[docs] could not start: ${(err as Error).message}`);
    }
    void this.westockCli.check();
    if (this.danjuanCli.enabled()) void this.danjuanCli.check();
    await this.restartHerd();
  }

  /** One message from an agent's `agentherd` MCP server, for the running herd. */
  mcp(token: string, msg: JsonRpcMessage): Promise<JsonRpcMessage | undefined> {
    const granted = this.modelGrants.get(token);
    if (granted !== undefined) return this.modelAuth(granted, msg);
    if (this.herd === undefined) throw new UnknownTokenError();
    return this.herd.mcp(token, msg);
  }

  /**
   * A short-lived token for Pi's next request to a subscription model (ADR 0068). The grant
   * names one service; Pi never gets the refresh token.
   */
  private async modelAuth(
    serviceId: string,
    msg: JsonRpcMessage,
  ): Promise<JsonRpcMessage | undefined> {
    if (msg.method === "notifications/hello") return undefined;
    const id = msg.id ?? null;
    const params = (msg.params ?? {}) as { service?: unknown };
    if (msg.method !== MODEL_AUTH_METHOD || params.service !== serviceId) {
      return { jsonrpc: "2.0", id, error: { code: -32601, message: "not allowed" } };
    }
    const service = this.settings().services.find((s) => s.id === serviceId);
    if (service === undefined) {
      return { jsonrpc: "2.0", id, error: { code: -32000, message: `no service "${serviceId}"` } };
    }
    try {
      const auth = await loginsFor(this.opts.secrets).auth(service);
      return { jsonrpc: "2.0", id, result: auth };
    } catch (error) {
      return { jsonrpc: "2.0", id, error: { code: -32000, message: (error as Error).message } };
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.shared?.host.close();
    delete this.shared;
    this.agentList.stop();
    this.socialList.stop();
    this.westockCli.stop();
    this.danjuanCli.stop();
    this.pluginList.stopAll();
    this.docList.stop();
    this.docHold.stop();
    this.wecomApps.close();
    this.setupRun++;
    await this.dingTalkAccount?.stop();
    await this.stopHerd();
  }

  private async stopHerd(): Promise<void> {
    const herd = this.herd;
    if (herd) this.weixinRead.get(herd)?.reclaim();
    this.herd = undefined;
    this.connected = false;
    const worker = this.memoryWorker;
    this.memoryWorker = undefined;
    await worker?.stop();
    if (herd !== undefined) await herd.stop();
  }

  async reconnect(): Promise<HostStatus> {
    await this.restartHerd();
    return this.status();
  }

  private async restartHerd(): Promise<void> {
    await this.stopHerd();
    const config = this.config();
    this.profileList = this.buildProfiles(config);
    this.refreshHerderChoice();
    if (config.channel === undefined || this.stopped) {
      this.emitStatus();
      return;
    }
    const locale = config.locale ?? DEFAULT_LOCALE;
    const herder = this.herderFactory();
    const weixin =
      config.channel.channelId === LOCAL ? this.opts.createWeixin?.(() => this.overBudget()) : undefined;
    const herd = new Herd({
      home: this.opts.home,
      userHome: this.opts.userHome ?? homedir(),
      channel: this.petFeed.wrap(
        weixin ?? (config.channel.channelId === LOCAL ? new LocalChannel() : this.opts.createChannel(locale)),
      ),
      binding: weixin ? { ...config.channel, channelId: weixin.id } : config.channel,
      ...(weixin ? { toolProgress: (event) => weixin.progress(event) } : {}),
      serializeLocalFolders: config.channel.channelId === LOCAL,
      requireOriginalSession: config.channel.channelId === LOCAL,
      mode: config.mode ?? "assist",
      locale,
      profiles: this.herdProfiles(),
      github: { run: this.opts.gh ?? runGh(withSystemProxy()) },
      socials: () => this.socialList.sources(),
      feeds: {
        on: () => FEED_SOURCES.filter((f) => this.feedList.on(f)),
        read: (source, query, mark) => this.feedList.read(source, query, mark),
      },
      westock: {
        state: () => ({
          enabled: this.westockCli.current().enabled,
          cliReady: this.westockCli.cliReady(),
        }),
        quote: (query) => this.westockCli.quote(query),
      },
      danjuan: {
        state: () => ({
          enabled: this.danjuanCli.enabled(),
          ready: this.danjuanCli.ready(),
          state: this.danjuanCli.current().state,
        }),
        holdings: (query) => this.danjuanCli.holdings(query),
      },
      toolNotes: () => this.toolNotes(),
      catalog: () => this.catalog(),
      openConnection: (name: string, app?: string) => this.openConnection(name, app),
      plugins: {
        list: () => this.pluginList.herderList(),
        call: (name: string, args: unknown) => this.pluginList.herderCall(name, args),
        skill: (name: string) => this.pluginList.skillText(name),
      },
      reportFiles: (text: string) => this.reportFiles(text),
      herderTurnAdded: () => {
        // Anything said makes the last guess stale (ADR 0084).
        this.petSuggestion = undefined;
        this.emit({ topic: "pet", data: this.pet() });
      },
      suggestion: {
        on: () => {
          const pet = petSettings(this.config());
          return pet.on && pet.suggest;
        },
        show: (text) => {
          this.petSuggestion = { text, at: new Date().toISOString() };
          this.emit({ topic: "pet", data: this.pet() });
        },
      },
      mailbox: {
        check: mailboxCheck({
          gh: this.opts.gh ?? runGh(withSystemProxy()),
          home: this.opts.userHome ?? homedir(),
          env: () => this.toolEnv(),
          apps: () => this.appList.appTools(),
          socials: () => this.socialList.sources(),
          ...(this.opts.fetch === undefined ? {} : { fetchFn: this.opts.fetch }),
          ...(this.opts.mailboxScript === undefined ? {} : { script: this.opts.mailboxScript }),
        }),
        digestHour: () => this.mailboxDigestHour(),
        ...(this.opts.mailboxTickMs === undefined ? {} : { tickMs: this.opts.mailboxTickMs }),
      },
      mailboxChanged: () => this.emit({ topic: "mailbox", data: this.mailbox() }),
      ...(herder === undefined ? {} : { herder }),
      ...(this.opts.mcpSocket === undefined
        ? {}
        : {
            mcpServer: (token: string) => mcpServerFor(this.opts.mcpSocket as string, token),
            apps: () =>
              combineApps([
                this.socialList.tools(this.appList.appTools()),
                this.feedList.tools(),
                this.westockCli.tools(),
                this.danjuanCli.tools(),
                this.pluginList.tools(),
                this.docList.tools(),
                this.wecomApps.apps(),
                this.dingTalkAccount === undefined
                  ? undefined
                  : dingtalkTools(this.dingTalkAccount),
              ]),
            appNames: () => [...this.appList.connectedNames(), ...this.wecomApps.connectedNames()],
          }),
      agentModels: {
        list: () =>
          modelChoices(
            this.settings(),
            this.profileList.map((p) => p.id),
          ),
        previewLaunch: (profileId, ref) => {
          const launch = modelLaunchFor(
            this.settings(),
            this.opts.secrets,
            profileId,
            ref,
            this.opts.env,
          );
          return { env: this.withToolPath(launch.env) };
        },
        launchFor: (profileId, ref) => {
          const launch = modelLaunchFor(
            this.settings(),
            this.opts.secrets,
            profileId,
            ref,
            this.opts.env,
          );
          const withPath = this.withToolPath(launch.env);
          if (profileId === "codex") return { env: withCodexHome(this.opts.home, withPath) };
          if (profileId === "claude") return { env: withClaudeHome(this.opts.home, withPath) };
          return { env: this.withModelGrant(withPath) };
        },
        check: (ref) => this.checkModel(ref),
        next: (profileId, failed, tried) => this.nextModel(profileId, failed, tried),
      },
      ...(this.opts.memoryJobs === true
        ? {
            embedder: this.memoryEmbedder(),
            memoryComplete: (system: string, user: string, signal: AbortSignal) =>
              this.memoryComplete(system, user, signal),
          }
        : {}),
    });
    herd.registry.onChange(() => this.emitTasks());
    try {
      await herd.start();
      this.herd = herd;
      this.writeWaitingProfile();
      this.startMemoryWorker(herd);
      this.connected = true;
      this.channelError = undefined;
      this.log(
        `[herd] connected; agents: ${this.profileList.map((p) => p.id).join(", ") || "none"}`,
      );
    } catch (error) {
      this.channelError = (error as Error).message;
      this.log(`[herd] could not connect: ${this.channelError}`);
      await herd.stop().catch(() => {});
    }
    this.emitStatus();
    this.emitTasks();
    this.socialsChanged();
  }

  private memoryEmbedder(): LocalEmbedder {
    if (this.embedder === undefined) {
      this.embedder = new LocalEmbedder(this.opts.home, (line) => this.log(line));
      this.embedder.warm();
    }
    return this.embedder;
  }

  private readonly logMemoryModel = (line: string): void => {
    this.log(this.herd?.store.memory.redact(line) ?? redact(line));
  };

  /** Memory jobs try the cheap models in turn, then the Herder's (ADR 0090). */
  private readonly memoryChain = new MemoryModelChain(() => {
    const ledger = this.herd?.store.herder;
    return memoryModels(
      this.settings(),
      this.opts.secrets,
      this.placement(),
      this.opts.env,
      (usage) => ledger?.meter("background", usage),
    );
  }, this.logMemoryModel);

  private readonly dreamChain = new MemoryModelChain(() => {
    const ledger = this.herd?.store.herder;
    return dreamModels(
      this.settings(),
      this.opts.secrets,
      this.placement(),
      this.opts.env,
      (usage) => ledger?.meter("background", usage),
    );
  }, this.logMemoryModel);

  private memoryComplete(
    system: string,
    user: string,
    signal: AbortSignal,
    beforeAttempt?: () => void,
  ): Promise<string> {
    return this.memoryChain.complete(system, user, signal, undefined, beforeAttempt);
  }

  private startMemoryWorker(herd: Herd): void {
    if (this.opts.memoryJobs !== true) return;
    const worker = new MemoryWorker({
      memory: herd.store.memory,
      transcript: (taskId) => herd.store.transcript(taskId),
      herderTurnsAfter: (afterId, limit) => herd.store.herderTurnsAfter(afterId, limit),
      complete: (system, user, signal) => this.memoryComplete(system, user, signal),
      dreamComplete: (system, user, signal) =>
        this.dreamChain.complete(system, user, signal, validateDreamReply),
      recentTurns: (limit) => herd.store.herderTurns(limit),
      recentTasks: (limit) =>
        herd.store.tasks(limit).map(({ task, failed, endedWhy }) => ({
          id: task.id,
          title: task.title,
          project: task.project,
          stage: task.stage,
          failed,
          ...(endedWhy === undefined ? {} : { endedWhy }),
          lastReport: task.lastReport,
          updatedAt: task.updatedAt,
        })),
      isQuietTime: () => inDreamQuietHours(petSettings(this.config()).quietHours, new Date()),
      embedder: this.memoryEmbedder(),
      log: (line) => this.log(line),
    });
    worker.start();
    this.memoryWorker = worker;
  }

  /** Antigravity runs with settings that ask before acting (ADR 0104); a failure is logged. */
  private antigravitySettings(): void {
    try {
      writeAntigravitySettings(this.opts.userHome ?? homedir());
    } catch (error) {
      console.error(
        `[agents] could not write Antigravity's settings: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private buildProfiles(config: CliConfig = this.config()): AgentProfile[] {
    if (this.opts.profiles !== undefined) return this.opts.profiles();
    const pi = piModelEnv(this.settings(), this.opts.secrets, this.opts.env);
    const profiles = availableProfiles({
      script: this.opts.script,
      configured: config.profiles ?? [],
      find: (id) => this.agentList.find(id)?.path,
      agentEnv: (id) => this.agentList.extraEnv(id),
      ...("env" in pi ? { piModelEnv: pi.env } : {}),
    });
    // Pi keeps its sessions here so an old task can be continued after a restart (ADR 0039).
    const sessionDir = join(this.opts.home, "pi-sessions");
    return profiles.map((p) => {
      if (p.id === "antigravity") this.antigravitySettings();
      const base =
        p.id === "pi" ? { ...p, env: { ...p.env, AGENTHERD_PI_SESSION_DIR: sessionDir } } : p;
      return { ...base, env: this.withToolPath(base.env) };
    });
  }

  /** Installed agents minus the ones sitting out after a failed start. */
  private herdProfiles(): AgentProfile[] {
    const now = Date.now();
    return this.profileList.filter((p) => (this.agentDownUntil.get(p.id) ?? 0) <= now);
  }

  private agentDown(id: string): void {
    this.agentDownUntil.set(id, Date.now() + AGENT_DOWN_MS);
    this.log(
      `[agents] ${id} could not start a task; new tasks skip it for ${AGENT_DOWN_MS / 60_000} min`,
    );
    this.herd?.setProfiles(this.herdProfiles());
    setTimeout(() => this.herd?.setProfiles(this.herdProfiles()), AGENT_DOWN_MS + 1000).unref();
  }

  private agentsChanged(): void {
    const before = this.profileList.map((p) => p.id).join(",");
    this.profileList = this.buildProfiles();
    this.herd?.setProfiles(this.herdProfiles());
    this.emit({ topic: "agents", data: this.agents() });
    if (this.profileList.map((p) => p.id).join(",") !== before) this.emitStatus();
  }

  agents(): AgentView[] {
    const pi = piModelEnv(this.settings(), this.opts.secrets, this.opts.env);
    return this.agentList.views(this.config().profiles ?? [], "ref" in pi ? { pi: pi.ref } : {});
  }

  installAgent(id: string): AgentView[] {
    this.agentList.install(id);
    return this.agents();
  }

  cancelInstall(id: string): AgentView[] {
    this.agentList.cancel(id);
    return this.agents();
  }

  /** Waits for agent downloads (tests). */
  agentsIdle(): Promise<void> {
    return this.agentList.idle();
  }

  removeAgent(id: string): AgentView[] {
    this.agentList.remove(id);
    return this.agents();
  }

  async verifyAgent(id: string): Promise<AgentCheck> {
    const profile = this.profileList.find((p) => p.id === id);
    if (profile === undefined) {
      return { id, ok: false, needsLogin: false, authMethods: [], error: "not installed", ms: 0 };
    }
    const check = await verifyProfile(profile, this.opts.verify ?? {});
    this.log(`[agents] check ${id}: ${check.ok ? "ok" : check.error}`);
    return check;
  }

  private herderFactory() {
    const gh = this.opts.gh ?? runGh(withSystemProxy());
    const choice = herderFromSettings(
      this.settings(),
      this.opts.secrets,
      this.opts.env,
      () => this.placement(),
      // The owner's own GitHub sign-in, when there is one, lifts GitHub's limit (ADR 0071).
      { githubToken: () => gh(["auth", "token"]) },
      () => this.herderWindow(),
    );
    return "factory" in choice ? choice.factory : undefined;
  }

  private refreshHerderChoice(): void {
    const choice = herderFromSettings(this.settings(), this.opts.secrets, this.opts.env, () =>
      this.placement(),
    );
    if ("reason" in choice) {
      this.herderReason = choice.reason;
      this.herderRef = undefined;
    } else {
      this.herderReason = undefined;
      this.herderRef = choice.ref;
    }
  }

  /** After a model change: rebuild the Herder in place; running tasks keep going. */
  private async applyModels(): Promise<void> {
    const before = this.herderRef;
    this.refreshHerderChoice();
    if (this.herd !== undefined && before !== this.herderRef) {
      await this.herd.setHerder(this.herderFactory());
    }
    this.profileList = this.buildProfiles();
    this.herd?.setProfiles(this.herdProfiles());
    this.log(`[herder] ${this.herderRef ?? `off: ${this.herderReason}`}`);
    this.emit({ topic: "models", data: this.models() });
    this.emit({ topic: "agents", data: this.agents() });
    this.emitStatus();
  }

  private emitStatus(): void {
    this.emit({ topic: "status", data: this.status() });
  }

  private emitTasks(): void {
    this.emit({ topic: "tasks", data: this.tasks() });
  }

  status(): HostStatus {
    const config = this.config();
    return {
      version: HOST_VERSION,
      home: this.opts.home,
      channel: {
        bound: config.channel !== undefined,
        ...(config.channel?.channelId === LOCAL ? (this.opts.createWeixin ? { weixin: true } : { local: true }) : {}),
        ...(config.channel?.data.appId === undefined ? {} : { appId: config.channel.data.appId }),
        connected: this.connected,
        ...(this.channelError === undefined ? {} : { error: this.channelError }),
      },
      herder: {
        on: this.herderRef !== undefined,
        ...(this.herderRef === undefined ? {} : { ref: this.herderRef }),
        ...(this.herderReason === undefined ? {} : { reason: this.herderReason }),
      },
      mode: this.herd?.getMode() ?? config.mode ?? "assist",
      locale: config.locale ?? DEFAULT_LOCALE,
      keepAwake: config.keepAwake ?? false,
      ...(config.obsidianVault ? { obsidianVault: config.obsidianVault } : {}),
      profiles: this.profileList.map((p) => p.id),
      pet: petSettings(config),
      herderWindow: this.herderWindow(),
    };
  }

  /** The Herder's working window the owner picked (ADR 0097); 0 is the model's whole window. */
  private herderWindow(): number {
    const w = this.config().herderWindow;
    return (HERDER_WINDOWS as readonly number[]).includes(w ?? -1)
      ? (w as number)
      : DEFAULT_HERDER_WINDOW;
  }

  /** Local hour (0–23) when the daily mailbox digest goes out; defaults to DIGEST_HOUR (9). */
  private mailboxDigestHour(): number {
    const h = this.config().mailboxDigestHour;
    return typeof h === "number" && Number.isInteger(h) && h >= 0 && h <= 23 ? h : DIGEST_HOUR;
  }

  /** The Herder's model's own context window, 0 when unknown. */
  private herderModelWindow(): number {
    const choice = modelFor(this.settings(), "herder");
    if (choice === undefined) return 0;
    try {
      return resolveModel(choice.service, choice.model).contextWindow ?? 0;
    } catch {
      return 0;
    }
  }

  private meter(days: number) {
    const date = new Date();
    date.setDate(date.getDate() - days + 1);
    return {
      rows: this.herd?.store.herder.meterRows(localDate(date.getTime())) ?? [],
      dailyUSD: this.config().luluDailyUSD ?? 0,
    };
  }
  private usageSummary(short = false) {
    if (!this.herd) return "用量暂不可用。";
    const { rows, dailyUSD } = this.meter(7);
    const today = localDate(Date.now());
    const daily = rows.filter((r) => r.day === today);
    const sum = (set: typeof rows, field: "requests" | "tokens" | "cost" | "unknown" | "failed") =>
      set.reduce((n, r) => n + r[field], 0);
    const cost = sum(daily, "cost");
    const cap = !dailyUSD
      ? "未设每日预算。"
      : cost >= dailyUSD
        ? "已达每日预算。"
        : "按已报费用，今日预算还剩 " + (dailyUSD - cost).toFixed(4) + " 美元。";
    const summary =
      "今天 " +
      sum(daily, "requests") +
      " 次请求，已报 " +
      cost.toFixed(4) +
      " 美元，" +
      sum(daily, "unknown") +
      " 次费用未知或为零。" +
      cap;
    if (short) return summary + "不含外部执行器。";
    return [
      summary,
      ...Object.entries({
        herder: "桌面主管",
        weixin: "微信主管",
        voice: "语聊",
        background: "后台及话题",
      }).flatMap(([source, label]) => {
        const group = daily.filter((r) => r.source === source);
        return group.length
          ? [
              label +
                " · " +
                sum(group, "requests") +
                " 次 · " +
                sum(group, "tokens") +
                " tokens · $" +
                sum(group, "cost").toFixed(4),
            ]
          : [];
      }),
      "近七天 " +
        sum(rows, "requests") +
        " 次请求，" +
        sum(rows, "tokens") +
        " tokens，已报 $" +
        sum(rows, "cost").toFixed(4) +
        "，失败 " +
        sum(rows, "failed") +
        " 次，未报价或零费用 " +
        sum(rows, "unknown") +
        " 次。",
      ...[...new Set(rows.map((r) => r.day))]
        .sort()
        .reverse()
        .map((day) => {
          const dailyRows = rows.filter((r) => r.day === day);
          return (
            day + " · " + sum(dailyRows, "requests") + " 次 · $" + sum(dailyRows, "cost").toFixed(4)
          );
        }),
      "未计入外部执行器。实际账单以服务商为准。",
    ].join("\n");
  }
  private overBudget() {
    const cap = this.config().luluDailyUSD;
    if (!cap || !this.herd) return false;
    return (
      this.meter(1)
        .rows.filter((r) => r.day === localDate(Date.now()))
        .reduce((sum, r) => sum + r.cost, 0) >= cap
    );
  }
  private voiceBusy = false;
  async voiceReply(text: string, history: string[]): Promise<string> {
    const herd = this.herd;
    if (
      !herd ||
      this.stopped ||
      this.voiceBusy ||
      !this.petFeed.connected ||
      this.petFeed.pending().length
    )
      throw Error("语聊暂不可用，请先查看桌宠状态。");
    if (
      !Array.isArray(history) ||
      history.length > 6 ||
      history.length % 2 ||
      [...history, text].some(
        (v) =>
          typeof v !== "string" ||
          !v.trim() ||
          v.length > 1800 ||
          herd.store.memory.redact(v) !== v,
      )
    )
      throw Error("语音内容无效或包含敏感信息。");
    const local = localQuestion(text);
    if (local === "usage") return this.usageSummary(true);
    if (local === "brief") return this.briefTasks(new Date());
    if (this.overBudget()) throw Error("今日已报费用达到预算，暂停语聊。");
    const ledger = herd.store.herder;
    const [model] = memoryModels(
      this.settings(),
      this.opts.secrets,
      this.placement(),
      this.opts.env,
      (u) => ledger.meter("voice", u),
    );
    if (!model) throw Error("请先配置可用的文字模型。");
    this.voiceBusy = true;
    try {
      const result = await model.complete(
        "你是噜噜，用简短的口语中文回答，最多120字。仅聊天，没有工具，不能执行操作或代用户确认。history 是最近的问答对。",
        JSON.stringify({ history, text }),
        AbortSignal.timeout(30000),
      );
      if (
        this.stopped ||
        this.herd !== herd ||
        !this.petFeed.connected ||
        this.petFeed.pending().length ||
        !result.trim()
      )
        throw Error();
      return herd.store.memory.redact(result.trim()).slice(0, 600);
    } catch {
      throw Error("语聊没有收到完整回复，请稍后再试。");
    } finally {
      this.voiceBusy = false;
    }
  }
  pet(withUsage = false): PetView {
    const date = new Date();
    const today = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 10);
    const usageToday =
      withUsage && this.herd
        ? (this.herd.store.herder.requestDays().days.find((d) => d.day === today) ?? {
            day: today,
            requests: 0,
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            cost: 0,
          })
        : undefined;
    const last = this.petFeed.last;
    const conversation = this.petConversation();
    const guess = this.petSuggestion;
    // A card that came after it waits for the owner: answering it comes first.
    const suggestion =
      guess === undefined || conversation.cards.some((c) => c.open && c.at > guess.at)
        ? undefined
        : guess.text;
    return {
      ...(usageToday ? { usageToday, meter: this.meter(7) } : {}),
      connected: this.petFeed.connected,
      ...(this.opts.home.includes(".lulu-wx-") &&
      readSharedLink(this.opts.userHome ?? homedir(), this.opts.home)
        ? { sharedAvailable: true }
        : {}),
      ...(last === undefined ? {} : { last }),
      pending: this.petFeed.pending(),
      ...conversation,
      ...(suggestion === undefined ? {} : { suggestion }),
    };
  }

  /**
   * The Herder's conversation and the cards sent to the owner, as herd.db keeps them: they reach
   * back past restarts (ADR 0072).
   */
  private petConversation(): Pick<PetView, "history" | "cards"> {
    const store = this.herd?.store;
    if (store === undefined) return { history: [], cards: [] };
    return petConversation(
      store.herderTurns(PET_HISTORY_MAX),
      store.ownerCards(PET_CARDS_MAX),
      (id) => store.task(id)?.task.title,
      (ref) => this.petFeed.isOpen(ref),
    );
  }

  private async topicReply(text: string, session?: string, reserve?: () => void) {
    if (topicUsesModel(text) && this.overBudget()) return "今日已报费用达到预算，暂停分析。";
    const bound = this.boundNotes(session);
    if (!bound) return "共享记忆未连接。";
    let attempts = 0;
    try {
      return await bound.access.topic(
        text,
        (system, user, signal) =>
          this.memoryComplete(system, user, signal, () => {
            if (this.overBudget() || this.boundNotes(session)?.access !== bound.access)
              throw Error("topic no longer available");
            if (++attempts > 4) throw Error("topic attempt limit");
            reserve?.();
          }),
        () => this.boundNotes(session)?.access === bound.access,
      );
    } catch {
      return "话题处理未确认，请查看记录后再试。";
    }
  }

  private sharedReply(text: string, session?: string): string {
    const unavailable = "共享记忆未连接，请检查本人微信绑定和预览桌宠。内容未发送给模型。";
    if (this.stopped || typeof text !== "string" || !isSharedCommand(text)) return unavailable;
    const bound = this.boundNotes(session);
    if (!bound) return unavailable;
    const { access, link } = bound;
    try {
      return (
        (session === undefined
          ? access.desktop(text)
          : access.weixin(link.owner, link.bot, text)) ?? unavailable
      );
    } catch {
      return "共享记忆操作未确认，请先用 /查共享 核对。没有自动重试。";
    }
  }

  private boundNotes(session?: string) {
    if (this.stopped) return;
    const status = this.status();
    const link = readSharedLink(this.opts.userHome ?? homedir(), this.opts.home);
    if (
      !link ||
      (status.mode !== "observe" && status.mode !== "assist") ||
      !status.channel.local ||
      !status.channel.bound ||
      !status.channel.connected ||
      (session !== undefined && session !== link.session)
    )
      return;
    try {
      if (this.shared?.session !== link.session) {
        this.shared?.host.close();
        delete this.shared;
        const host = openLuluHost(join(this.opts.home, "shared-notes"));
        try {
          this.shared = { host, access: host.bind(link.owner, link.bot), session: link.session };
        } catch (error) {
          host.close();
          throw error;
        }
      }
      return { access: this.shared.access, link };
    } catch {
      return;
    }
  }

  private readonly weixinRead = new WeakMap<Herd, WeixinRead>();

  weixinAgent(input: WeixinReadRequest): WeixinReadResult {
    const herd = this.herd;
    if (this.stopped || !herd || !input?.session || typeof input.session !== "string")
      return { state: "denied" };
    const status = this.status();
    const link = readSharedLink(this.opts.userHome ?? homedir(), this.opts.home);
    if (
      !link ||
      (status.mode !== "observe" && status.mode !== "assist") ||
      !status.channel.local ||
      !status.channel.bound ||
      !status.channel.connected
    ) {
      if (this.weixinRead.get(herd)?.reclaim()) this.emitTasks?.();
      return { state: "denied" };
    }
    if (link.session !== input.session) {
      if (this.weixinRead.get(herd)?.bind(JSON.stringify(link))) this.emitTasks?.();
      return { state: "denied" };
    }
    let access = this.weixinRead.get(herd);
    if (!access) {
      access = new WeixinRead();
      this.weixinRead.set(herd, access);
    }
    const binding = JSON.stringify(link);
    return access.run(input, binding, this.opts.home, herd, this.weixinPolicy(herd, link));
  }

  weixinOpen(taskId: string, scope: "read" | "text"): boolean {
    const herd = this.herd;
    const link = readSharedLink(this.opts.userHome ?? homedir(), this.opts.home);
    if (!herd || !link || typeof taskId !== "string") return false;
    try {
      this.weixinBinding(link.session);
    } catch {
      return false;
    }
    let access = this.weixinRead.get(herd);
    if (!access) {
      access = new WeixinRead();
      this.weixinRead.set(herd, access);
    }
    return access.open(
      taskId,
      scope,
      JSON.stringify(link),
      this.opts.home,
      herd,
      this.weixinPolicy(herd, link),
    );
  }

  private weixinPolicy(
    herd: Herd,
    link: NonNullable<ReturnType<typeof readSharedLink>>,
  ): WeixinPolicy {
    const binding = JSON.stringify(link);
    return {
      bindingId: link.link,
      changed: () => {
        if (this.herd === herd && !this.stopped) this.emitTasks?.();
      },
      authority: (row) => {
        try {
          if (
            this.herd !== herd ||
            this.stopped ||
            row.profileId !== "pi" ||
            !row.task.model ||
            this.opts.profiles ||
            this.config().profiles?.some((p) => p.id === "pi")
          )
            return;
          if (
            this.weixinBinding(link.session) !== link.link ||
            JSON.stringify(readSharedLink(this.opts.userHome ?? homedir(), this.opts.home)) !==
              binding
          )
            return;
          const bin = this.agentList.find("pi");
          const profile = this.herdProfiles().find((p) => p.id === "pi");
          if (
            !bin ||
            !["managed", "bundled"].includes(bin.source) ||
            !profile ||
            JSON.stringify(profile.command) !== JSON.stringify(piProfile(bin.path).command) ||
            profile.env.AGENTHERD_PI_SESSION_DIR !== join(this.opts.home, "pi-sessions")
          )
            return;
          const files = [bin.path, profile.command[1]].map((file) => {
            if (!file) throw Error();
            const st = lstatSync(file);
            if (!st.isFile()) throw Error();
            return [st.dev, st.ino, st.ctimeMs, st.size];
          });
          // The fingerprint lives only in this grant. A changed account or endpoint
          // cannot inherit permission to send the original session to another model.
          const launch = modelLaunchFor(
            this.settings(),
            this.opts.secrets,
            "pi",
            row.task.model,
            this.opts.env,
          );
          return createHash("sha256")
            .update(JSON.stringify([bin, files, launch.env]))
            .digest("hex");
        } catch {
          return;
        }
      },
    };
  }

  weixinReclaim(taskId: string): boolean {
    if (!this.herd || typeof taskId !== "string" || !taskId) return false;
    const revoked = this.weixinRead.get(this.herd)?.reclaim(taskId) ?? false;
    if (revoked) this.emitTasks();
    return revoked;
  }

  weixinStyle(session: string, edit?: WeixinStyleEdit): WeixinStyleResult {
    if (!this.herd) return { state: "denied" };
    return weixinStyle(this.herd.store.memory, () => this.weixinBinding(session), edit);
  }

  weixinShared(session: string, text: string): string {
    if (typeof session !== "string" || !session) return "共享记忆未连接。";
    if (typeof text === "string" && isLuluMemoryRequest(text)) {
      const status = this.status();
      if (
        this.stopped ||
        !this.herd ||
        (status.mode !== "observe" && status.mode !== "assist") ||
        !status.channel.local ||
        !status.channel.bound ||
        !status.channel.connected ||
        readSharedLink(this.opts.userHome ?? homedir(), this.opts.home)?.session !== session
      )
        return "共享记忆未连接。";
      return luluMemory(this.herd.store.memory, text, true) ?? "未识别记忆请求。";
    }
    return this.sharedReply(text, session);
  }

  async weixinTurn(input: WeixinTurn) {
    const status = this.status();
    const port = this.herd?.herderPort();
    if (
      !port?.weixinTurn ||
      (status.mode !== "observe" && status.mode !== "assist") ||
      !status.channel.local ||
      !status.channel.bound ||
      !status.channel.connected
    )
      throw Error("Local Herder unavailable");
    if (
      !input ||
      typeof input.text !== "string" ||
      !input.text.trim() ||
      isSharedCommand(input.text) ||
      input.text.length > 3000 ||
      (input.locationPending !== undefined && typeof input.locationPending !== "boolean") ||
      !Array.isArray(input.history) ||
      input.history.length > 12 ||
      input.history.length % 2 ||
      input.history.some((s) => typeof s !== "string" || s.length > 3000) ||
      !Number.isInteger(input.budget) ||
      input.budget < 1 ||
      input.budget > 30
    )
      throw Error("Invalid Weixin turn");
    const { session, ...turn } = input;
    const linked =
      !!session &&
      readSharedLink(this.opts.userHome ?? homedir(), this.opts.home)?.session === session;
    if (isTopic(input.text)) {
      let requests = 0;
      const limit = topicUsesModel(input.text) ? input.budget : 0;
      const reply = linked
        ? await this.topicReply(input.text, session, () => {
            if (requests >= limit) throw Error("topic attempt limit");
            requests++;
          })
        : "共享记忆未连接。";
      return { requests, reply };
    }
    if (this.overBudget()) return { requests: 0, reply: "今日已报费用达到预算，请在电脑查看。" };
    const style = linked && this.herd ? sharedStyle(this.herd.store.memory) : undefined;
    const result = await port.weixinTurn({ ...turn, style });
    if (this.herd?.herderPort() !== port) throw Error("Herder changed");
    if (
      linked &&
      this.herd &&
      result.reply &&
      !result.action &&
      !result.askLocation &&
      result.reply.length < 2800
    ) {
      const hint = styleHint(this.herd.store.memory, input.text);
      if (hint) return { ...result, reply: result.reply + "\n" + hint };
    }
    return result;
  }

  async weixinContinue(
    id: string,
    updatedAt: string,
    prompt: string,
  ): Promise<"queued" | "changed" | "unavailable"> {
    const herd = this.herd;
    const status = this.status();
    if (
      !herd ||
      (status.mode !== "observe" && status.mode !== "assist") ||
      !status.channel.local ||
      !status.channel.bound ||
      !status.channel.connected ||
      typeof id !== "string" ||
      !id ||
      typeof updatedAt !== "string" ||
      !updatedAt ||
      typeof prompt !== "string" ||
      !prompt.trim() ||
      prompt.length > 800 ||
      prompt.includes("\0")
    )
      return "changed";
    const saved = herd.store.task(id);
    const dir = saved?.cwd;
    if (
      !saved ||
      !["pi", "codex", "claude"].includes(saved.profileId) ||
      !dir ||
      !weixinDir(this.opts.home, dir) ||
      saved.task.updatedAt !== updatedAt ||
      !["done", "failed", "stuck"].includes(saved.task.stage) ||
      herd.store.openItems().some((item) => item.sessionId === id)
    )
      return "changed";
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (
      !info?.isDirectory() ||
      (process.platform !== "win32" && (info.mode & 0o077) !== 0) ||
      !saved.agentSessionId ||
      !status.profiles.includes(saved.profileId)
    )
      return "unavailable";
    try {
      await herd.queueOwnerFollowUp(id, prompt.trim());
      return "queued";
    } catch {
      return "unavailable";
    }
  }

  private weixinBinding(session: string) {
    const s = this.status();
    const link = readSharedLink(this.opts.userHome ?? homedir(), this.opts.home);
    if (
      this.stopped ||
      !this.herd ||
      !link ||
      link.session !== session ||
      !s.channel.local ||
      !s.channel.bound ||
      !s.channel.connected ||
      !["observe", "assist"].includes(s.mode)
    )
      throw Error("微信绑定或本机权限失效");
    return link.link;
  }

  weixinExecutors(session: string) {
    const binding = this.weixinBinding(session);
    const settings = this.settings();
    const status = this.status();
    const profiles = this.herdProfiles().filter(
      (p) =>
        status.profiles.includes(p.id) && !p.ownModels && ["pi", "codex", "claude"].includes(p.id),
    );
    const primary = settings.roles.pi;
    const executors: WeixinExecutor[] = [];
    const now = Date.now();
    for (const { ref, agents } of modelChoices(
      settings,
      profiles.map((p) => p.id),
    )) {
      const cached = this.modelChecks?.get(ref);
      if (cached && !cached.result.ok && cached.until > now) continue;
      for (const profile of agents) {
        try {
          // Only resolve local configuration. No sign-in, provider call or model grant.
          const launch = modelLaunchFor(settings, this.opts.secrets, profile, ref, this.opts.env);
          const pi = launch.env[PI_MODEL_ENV];
          if (pi && typeof JSON.parse(pi)[LOGIN_FIELD] === "string" && !this.opts.mcpSocket)
            continue;
          const runner = profiles.find((p) => p.id === profile);
          const preferred = !!primary && ref === primary.serviceId + "/" + primary.model;
          const revision = createHmac("sha256", selectionKey)
            .update(
              JSON.stringify([
                binding,
                session,
                ref,
                profile,
                preferred,
                runner?.command,
                runner?.env,
                launch.env,
              ]),
            )
            .digest("hex");
          executors.push({
            profile,
            model: ref,
            cost: "unknown",
            primary: preferred,
            credentials: "configured",
            workspace: "private",
            resume:
              profile === "pi" && runner?.env?.AGENTHERD_PI_SESSION_DIR
                ? "check-original"
                : "unverified",
            revision,
          });
        } catch {
          /* A missing credential or incompatible endpoint removes only this pair. */
        }
      }
    }
    executors.sort((a, b) => Number(b.primary) - Number(a.primary));
    return { state: executors.length ? "ok" : "unconfigured", executors };
  }

  weixinLookup(session: string, requestId: string) {
    return dispatchRecord(this.opts.home, this.weixinBinding(session), requestId).lookup(
      (id, folder) => {
        const row = this.herd?.store.task(id);
        return row?.task.id === id && row.cwd === join(this.opts.home, folder);
      },
    );
  }

  async weixinDispatch(prompt: string, route: WeixinRoute): Promise<string> {
    const binding = this.weixinBinding(route.session);
    if (
      typeof route.ownerRequest !== "string" ||
      !route.ownerRequest.trim() ||
      route.ownerRequest.length > 6000
    )
      throw Error("执行器或模型已变化");
    const {
      named,
      model: specified,
      conflict,
      limited,
      excluded,
    } = executorIntent(route.ownerRequest);
    if (limited) throw Error("无法保证费用上限，未提交");
    if (conflict) throw Error("本人指定的执行器不唯一");
    const choices = this.weixinExecutors(route.session).executors.filter(
      (c) => !excluded.has(c.profile) && (!specified || specified === c.model),
    );
    if (named && route.profile && named !== route.profile)
      throw Error("不允许替换本人指定的执行器");
    if (route.profile === undefined && route.model === undefined && route.ownerRequest === prompt) {
      const preferred = manualExecutor(prompt, choices);
      if (!preferred) throw Error("没有唯一的可用模型，请指定执行器和模型");
      route = { ...route, model: preferred.model, profile: preferred.profile };
    }
    const taskIntent = executorIntent(prompt);
    if (
      taskIntent.conflict ||
      taskIntent.limited ||
      (taskIntent.named && taskIntent.named !== route.profile) ||
      (taskIntent.model && taskIntent.model !== route.model) ||
      (route.profile && taskIntent.excluded.has(route.profile))
    )
      throw Error("任务内容与所选执行器、模型或费用限制不一致");
    const selected = choices.find((c) => c.profile === route.profile && c.model === route.model);
    if (!selected || (route.revision !== undefined && route.revision !== selected.revision))
      throw Error("执行器或模型已变化");
    if (!selected.primary && (!route.revision || route.confirmed !== true))
      throw Error("请先确认所选非默认模型和可能的费用");
    route = { ...route, revision: selected.revision };
    return dispatchRecord(this.opts.home, binding, route.requestId).submit(() =>
      this.weixinStart(prompt, true, { ...route, [verifiedRoute]: binding }),
    );
  }

  async weixinStart(
    prompt: string,
    independent = false,
    route?: WeixinRoute & { [verifiedRoute]: string },
  ): Promise<string> {
    if (route && !route[verifiedRoute]) throw Error("需先登记微信请求");
    if (
      typeof prompt !== "string" ||
      !prompt.trim() ||
      prompt.length > 3000 ||
      prompt.includes("\0")
    )
      throw new Error("微信任务内容无效");
    const herd = this.herd;
    const status = this.status();
    if (!herd || !status.channel.local || !status.channel.bound || !status.channel.connected)
      throw new Error("请先连接本地桌宠");
    if (status.mode !== "observe" && status.mode !== "assist")
      throw new Error("微信任务仅支持观察或辅助模式");
    const intent = executorIntent(route?.ownerRequest ?? prompt);
    if (intent.limited || intent.conflict) throw Error("费用上限或执行器要求无法核实");
    let runner: string, model: string;
    if (route) {
      const selected = this.weixinExecutors(route.session).executors.find(
        (c) =>
          c.profile === route.profile && c.model === route.model && c.revision === route.revision,
      );
      if (!independent || !selected || this.weixinBinding(route.session) !== route[verifiedRoute])
        throw Error("执行器选择已失效");
      runner = selected.profile;
      model = selected.model;
    } else {
      const settings = this.settings();
      const pi = piModelEnv(settings, this.opts.secrets, this.opts.env);
      if (!("ref" in pi)) throw Error("请在电脑上配置 Pi 默认模型");
      model = pi.ref;
      if (intent.model && intent.model !== model)
        throw Error("指定模型与默认模型不同，请在新版选择");
      const ids = this.herdProfiles()
        .filter(
          (p) =>
            status.profiles.includes(p.id) &&
            !p.ownModels &&
            ["pi", "codex", "claude"].includes(p.id) &&
            !intent.excluded.has(p.id),
        )
        .map((p) => p.id);
      const runners = modelChoices(settings, ids).find((m) => m.ref === model)?.agents ?? [];
      if (!runners.length || (intent.named && !runners.includes(intent.named)))
        throw Error("执行器不可用或不支持默认模型");
      runner = intent.named ?? agentForModel(model, ids, complexCode(prompt), runners);
    }
    const dir = join(
      this.opts.home,
      independent === true ? "weixin-task-" + randomBytes(12).toString("hex") : "weixin-workspace",
    );
    mkdirSync(dir, { recursive: independent !== true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory() || (process.platform !== "win32" && (info.mode & 0o077) !== 0))
      throw new Error("微信任务目录必须是私有目录");
    const text = prompt.trim();
    const checklist = taskChecklist(text);
    const args = [
      runner,
      dir,
      text,
      checklist ? composeTaskPrompt(text, checklist) : text,
      model,
    ] as const;
    const { taskId, turn } = route
      ? await herd.startTask(...args, undefined, undefined, "owner", (id, cwd) => {
          const binding = this.weixinBinding(route.session);
          if (binding !== route[verifiedRoute] || herd !== this.herd || cwd !== dir)
            throw Error("任务目录或宿主已变化");
          if (
            !this.weixinExecutors(route.session).executors.some(
              (c) => c.revision === route.revision && c.profile === runner && c.model === model,
            )
          )
            throw Error("执行器配置在启动前已变化");
          dispatchRecord(this.opts.home, binding, route.requestId).reserve(id, basename(dir));
          herd.store.audit("weixin.executor.selected", {
            taskId: id,
            profile: runner,
            model,
            reason: intent.named
              ? "owner-named"
              : route.confirmed
                ? "owner-confirmed"
                : "planner-selected",
            cost: "unknown",
          });
        })
      : await herd.startTask(...args);
    // The native task board owns the result. Do not hold the bridge while waiting for approval.
    turn.catch(() => {});
    return taskId;
  }

  private briefTasks(now: Date) {
    if (!this.herd) return "";
    const b = taskBrief(this.herd.tasks(), localDate(now.getTime()));
    return (
      "电脑任务 · 今日完成 " +
      b.finished +
      " 项，进行中 " +
      b.running +
      " 项，待关注 " +
      b.attention +
      " 项。"
    );
  }
  async goalReminder(): Promise<string | undefined> {
    if (!this.petFeed.connected || this.petFeed.pending().length) return;
    const now = new Date();
    return goalReminder(this.opts.home, now, () => this.briefTasks(now));
  }

  private workCommand?: ReturnType<typeof workspace>;
  async petSay(text: string, paths: string[] = []): Promise<PetView> {
    const locale = this.config().locale ?? DEFAULT_LOCALE;
    if (
      !paths.length &&
      /^[/／]?(?:权限与决策|查看决策记忆|当前审批模式)[。？?]?$/u.test(text.trim())
    ) {
      if (!this.herd) return { ...this.pet(), goalReply: "主管暂未连接。" };
      const mode = this.herd.getMode();
      const memory = this.herd.store.memory;
      const decisions = memory.list({ kinds: ["decision"] });
      const lines = [
        "当前审批模式 · " +
          { observe: "观察", assist: "辅助", auto: "自动" }[mode] +
          "（" +
          mode +
          "）",
        "待处理 " +
          this.herd.store.openItems().length +
          " 项。" +
          (this.status().channel.weixin
            ? "桌宠和本人微信共用审批。可在桌面处理，也可引用对应微信回复「同意」或「拒绝」。"
            : mode === "observe"
              ? "观察模式由本人决定。微信仅支持部分 Pi 审批，其余请在电脑处理。"
              : "微信任务入口仅支持观察模式。"),
        "长期决策 " + decisions.length + " 条，以下最多显示 5 条。完整记录可在记忆页查看或忘掉。",
        ...decisions
          .slice(0, 5)
          .map((d) => "· " + Array.from(memory.redact(d.abstract)).slice(0, 120).join("")),
        "本次查看没有批准操作，也没有更改规则。",
      ];
      return { ...this.pet(), goalReply: lines.join("\n") };
    }
    if (!paths.length && localQuestion(text) === "usage")
      return { ...this.pet(), goalReply: this.usageSummary() };
    if (/^[/／]每日预算(?:\s|$)/u.test(text.trim())) {
      const amount = text.trim().split(/\s+/u);
      if (
        paths.length ||
        amount.length !== 2 ||
        !(
          amount[1] === "关闭" ||
          (/^\d{1,4}(?:\.\d{1,2})?$/u.test(amount[1]) && Number(amount[1]) > 0)
        )
      )
        return { ...this.pet(), goalReply: "用法：/每日预算 2.50 或 /每日预算 关闭（美元）。" };
      const daily = amount[1] === "关闭" ? 0 : Number(amount[1]);
      writeConfig(this.opts.home, { ...this.config(), luluDailyUSD: daily });
      return {
        ...this.pet(),
        goalReply: daily
          ? "已设每日 $" + daily + "。已报费用达线后暂停新对话和分析，未报价费用无法计入。"
          : "已关闭每日费用限制。",
      };
    }
    if (isWorkCommand(text)) {
      if (paths.length || this.stopped)
        return { ...this.pet(), goalReply: "请在桌宠运行时仅发送文字指令。" };
      this.workCommand ??= workspace(this.opts.home);
      const reply = await this.workCommand(text);
      return { ...this.pet(), goalReply: typeof reply === "string" ? reply : "仅微信可回传文件。" };
    }
    if (!paths.length) {
      const result = findLessons(this.opts.home, text);
      if (result !== undefined) return { ...this.pet(), goalReply: result };
    }
    const pdf = await pdfLookup(text, paths);
    if (pdf !== undefined) return { ...this.pet(), goalReply: pdf };
    const paired = this.opts.createWeixin && this.config().channel?.channelId === LOCAL;
    if (paired && (isSharedCommand(text) || (/^[/／]/u.test(text.trimStart()) && isTopic(text))))
      return { ...this.pet(), goalReply: "这条旧版指令在微信共享会话中不可用，未发送给模型。" };
    if (!paired && isTopic(text))
      return {
        ...this.pet(),
        goalReply: paths.length ? "话题仅接收文字。" : await this.topicReply(text),
      };
    if (isSharedCommand(text)) {
      const goalReply = paths.length ? "共享记忆仅接收文字，请移除附件。" : this.sharedReply(text);
      return { ...this.pet(), goalReply };
    }
    if (!paths.length && this.herd && /\/\.lulu-wx-[a-f0-9]{24}$/.test(this.opts.home)) {
      const reply = luluMemory(this.herd.store.memory, text);
      if (reply !== undefined) return { ...this.pet(), goalReply: reply };
    }
    const goalReply = await goalDialog(
      this.opts.home,
      text,
      paths.length > 0,
      (system, user, signal) =>
        this.overBudget()
          ? Promise.reject(Error("今日已报费用达到预算"))
          : this.memoryComplete(system, user, signal),
    );
    if (goalReply !== undefined) {
      const companionCue = feeling(text);
      const tasks = /^(?:[/／](?:目标\s*)?简报|今日简报)[。！!？?]?$/u.test(text.trim())
        ? this.briefTasks(new Date())
        : "";
      return {
        ...this.pet(),
        goalReply: tasks ? tasks + "\n" + goalReply : goalReply,
        ...(companionCue ? { companionCue } : {}),
      };
    }
    if (this.overBudget())
      return {
        ...this.pet(),
        goalReply: "今日已报费用达到预算，暂停普通对话。可用 /每日预算 调整。",
      };
    await this.petFeed.say(text, droppedFiles(paths, locale));
    if (!paths.length && this.herd && /\/\.lulu-wx-[a-f0-9]{24}$/.test(this.opts.home)) {
      const hint = styleHint(this.herd.store.memory, text);
      if (hint) return { ...this.pet(), goalReply: hint };
    }
    return this.pet();
  }

  async petPress(target: string, action: string): Promise<PetView> {
    await this.petFeed.press(target, action);
    return this.pet();
  }

  async stopTask(taskId: string): Promise<void> {
    const herd = this.herd;
    if (herd === undefined) throw new Error("Lulu is not running");
    this.weixinReclaim(taskId);
    await herd.stopTask(taskId);
  }

  tasks(): TasksView {
    const herd = this.herd;
    if (herd === undefined) return { tasks: [], items: [] };
    const tasks = herd.tasks();
    const titles = new Map(tasks.map((t) => [t.id, t.title]));
    const items: ItemSummary[] = herd.store.openItems().map((i) => {
      const taskTitle = titles.get(i.sessionId);
      const tool = i.toolCall;
      let operation: ItemSummary["operation"];
      if (i.profileId === "pi" && tool && i.body) {
        if (tool.kind === "execute" && tool.command === i.body) operation = "command";
        else if (
          tool.command === undefined &&
          tool.paths?.length === 1 &&
          tool.paths[0] === i.body
        ) {
          if (tool.kind === "edit") operation = "file-edit";
          if (tool.kind === "read") operation = "file-read";
        }
      }
      return {
        id: i.id,
        sessionId: i.sessionId,
        title: i.title,
        body: i.body,
        risk: i.risk,
        createdAt: i.createdAt,
        cwd: i.cwd,
        profileId: i.profileId,
        ...(operation ? { operation } : {}),
        ...(taskTitle === undefined ? {} : { taskTitle }),
      };
    });
    const weixinAccess = this.weixinRead?.get(herd)?.view();
    return { tasks, items, ...(weixinAccess ? { weixinAccess } : {}) };
  }

  transcript(taskId: string): TranscriptView {
    return this.herd?.transcript(taskId) ?? { entries: [], live: "" };
  }

  taskActions(taskId: string): OutsideActionView[] {
    return (this.herd?.actions(taskId) ?? []).map((a) => ({
      id: a.id,
      kind: a.kind,
      title: a.title,
      state: a.state,
      startedAt: a.startedAt,
      ...(a.endedAt === undefined ? {} : { endedAt: a.endedAt }),
    }));
  }

  herderActivity(limit = HERDER_ACTIVITY_TURNS): HerderActivityView {
    const store = this.herd?.store;
    if (store === undefined) return { turns: [], incidents: [], total: 0 };
    const all = activityTurns(store.herderLog());
    const turns = all.slice(-Math.max(1, limit)).reverse();
    // Incidents since the oldest turn shown; tool calls are already in the turns.
    const since = turns.at(-1)?.at ?? "";
    const incidents = store
      .auditRowsLike("herder.", HERDER_INCIDENTS_MAX)
      .filter((r) => !HERDER_ROUTINE.has(r.kind) && r.at >= since)
      .reverse()
      .map((r) => ({ at: r.at, kind: r.kind, data: r.data }));
    return { turns, incidents, total: all.length };
  }

  herderContext(known?: string): HerderContextView | HerderContextSame {
    const store = this.herd?.store;
    if (store === undefined) throw new Error("Lulu is not running yet");
    const on = this.herd?.herderPort() !== undefined;
    const windows = { model: this.herderModelWindow(), choice: this.herderWindow() };
    const key = `${on ? 1 : 0}|${windows.model}|${windows.choice}|${store.herder.version()}`;
    if (known === key) return { key, unchanged: true };
    if (this.contextView?.key !== key) {
      this.contextView = herderContextView(store, on, key, windows);
    }
    return this.contextView;
  }

  herderMessages(from: number, to: number): HerderMessageView[] {
    const store = this.herd?.store;
    if (store === undefined) throw new Error("Lulu is not running yet");
    return herderMessages(store, from, to);
  }

  herderContextFold(blockId: string): string {
    const store = this.herd?.store;
    if (store === undefined) throw new Error("Lulu is not running yet");
    return foldText(store, blockId);
  }

  herderContextText(target: HerderContextTextTarget): string {
    const store = this.herd?.store;
    if (store === undefined) throw new Error("Lulu is not running yet");
    return herderContextText(store, target);
  }

  memories(): MemoryView {
    const memory = this.herd?.store.memory;
    if (memory === undefined) {
      return {
        entries: [],
        deleted: [],
        used: { profile: 0, owner: 0, decision: 0, note: 0 },
        caps: { ...RESIDENT_CAPS },
        ready: false,
      };
    }
    return {
      entries: memory.list(),
      deleted: memory.list({ status: "deleted" }).slice(0, MEMORY_DELETED_SHOWN),
      used: {
        profile: memory.used("profile"),
        owner: memory.used("owner"),
        decision: memory.used("decision"),
        note: memory.used("note"),
      },
      caps: { ...RESIDENT_CAPS },
      ready: true,
    };
  }

  editMemory(id: string, text: string): MemoryView {
    const memory = this.ownMemory();
    const abstract = text.trim();
    if (abstract === "") throw new Error("the text is empty");
    memory.write([{ op: "replace", id, abstract }], { actor: "owner", source: "owner_edit" });
    return this.memories();
  }

  forgetMemory(id: string): MemoryView {
    const memory = this.ownMemory();
    memory.setStatus(id, "deleted");
    memory.log("owner.forgot", memory.get(id)?.abstract ?? "", id);
    return this.memories();
  }

  restoreMemory(id: string): MemoryView {
    const memory = this.ownMemory();
    memory.setStatus(id, "active");
    memory.log("owner.restored", memory.get(id)?.abstract ?? "", id);
    return this.memories();
  }

  ownerProfile(): OwnerProfile {
    const out: OwnerProfile = {};
    for (const r of this.herd?.store.memory.list({ kinds: ["profile"] }) ?? []) {
      const field = profileField(r.abstract);
      if (field !== undefined) out[field] = profileValue(r.abstract);
    }
    for (const [field, value] of Object.entries(this.config().profileWaiting ?? {})) {
      if (!isProfileField(field) || value === undefined) continue;
      if (value === "") delete out[field];
      else out[field] = value;
    }
    return out;
  }

  setProfile(field: ProfileFieldName, value: string): OwnerProfile {
    if (!isProfileField(field)) {
      throw new Error(`field must be one of ${PROFILE_FIELD_NAMES.join(", ")}`);
    }
    const text = value.replace(/\s+/g, " ").trim();
    if (text.length > PROFILE_VALUE_MAX) {
      throw new Error(`${field} must be at most ${PROFILE_VALUE_MAX} characters`);
    }
    const memory = this.herd?.store.memory;
    if (memory === undefined) {
      const config = this.config();
      writeConfig(this.opts.home, {
        ...config,
        profileWaiting: { ...config.profileWaiting, [field]: text },
      });
      return this.ownerProfile();
    }
    writeProfileField(memory, field, text);
    return this.ownerProfile();
  }

  /** Writes the profile fields set while AgentHerd was not running (ADR 0091). */
  private writeWaitingProfile(): void {
    const memory = this.herd?.store.memory;
    const config = this.config();
    const waiting = config.profileWaiting;
    if (memory === undefined || waiting === undefined) return;
    try {
      for (const [field, value] of Object.entries(waiting)) {
        if (isProfileField(field) && value !== undefined) writeProfileField(memory, field, value);
      }
      const { profileWaiting: _written, ...rest } = config;
      writeConfig(this.opts.home, rest);
    } catch (error) {
      this.log(`[memory] could not write the profile: ${(error as Error).message}`);
    }
  }

  private ownMemory() {
    const memory = this.herd?.store.memory;
    if (memory === undefined) throw new Error("Lulu is not running; check your message channel");
    return memory;
  }

  providers(): ProviderView[] {
    return builtinProviders();
  }

  /** The environment tools run in: ours, with `<home>/bin` on the path. */
  private toolEnv(): Record<string, string> {
    const base: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.opts.env ?? process.env)) {
      if (v !== undefined) base[k] = v;
    }
    return this.withToolPath(base);
  }

  /** Prepends `<home>/bin` (`westock`, etc.) to `PATH` when present without duplicating `Path`/`PATH` (ADR 0076). */
  private withToolPath(env: Record<string, string>): Record<string, string> {
    const dir = this.westockCli.binDir();
    if (dir === undefined) return env;
    const plat = this.opts.target?.startsWith("win32-") ? "win32" : process.platform;
    const sep = plat === "win32" ? win32.delimiter : posix.delimiter;
    const base = this.opts.env ?? process.env;
    const pathKey =
      Object.keys(env).find((k) => k.toUpperCase() === "PATH") ??
      Object.keys(base).find((k) => k.toUpperCase() === "PATH") ??
      "PATH";
    const current = env[pathKey] ?? base[pathKey] ?? "";
    const parts = current.split(sep).filter((p) => p !== "");
    if (parts.includes(dir)) return env;
    return { ...env, [pathKey]: current === "" ? dir : `${dir}${sep}${current}` };
  }

  /** Pi with a subscription model gets a socket and a token to ask for its tokens on. */
  private withModelGrant(env: Record<string, string>): Record<string, string> {
    const raw = env[PI_MODEL_ENV];
    if (raw === undefined || this.opts.mcpSocket === undefined) return env;
    let service: unknown;
    try {
      service = (JSON.parse(raw) as Record<string, unknown>)[LOGIN_FIELD];
    } catch {
      return env;
    }
    if (typeof service !== "string") return env;
    const token = randomBytes(24).toString("hex");
    this.modelGrants.set(token, service);
    return { ...env, [PI_AUTH_SOCKET_ENV]: this.opts.mcpSocket, [PI_AUTH_TOKEN_ENV]: token };
  }

  models(): ModelsView {
    const settings = this.settings();
    return {
      services: settings.services.map((s) => ({
        ...s,
        hasKey: serviceReady(s, this.opts.secrets, this.opts.env),
      })),
      roles: settings.roles,
    };
  }

  async putService(service: ModelService, key?: string): Promise<ModelsView> {
    const next = putService(this.settings(), cleanService(service));
    if (typeof key === "string") this.writeKey(service.id, key);
    this.saveSettings(next);
    await this.applyModels();
    return this.models();
  }

  async removeService(serviceId: string): Promise<ModelsView> {
    this.saveSettings(removeService(this.settings(), serviceId));
    this.opts.secrets.delete(modelKeyAccount(serviceId));
    loginsFor(this.opts.secrets).logout(serviceId);
    await this.applyModels();
    return this.models();
  }

  async setKey(serviceId: string, key: string): Promise<ModelsView> {
    if (!this.settings().services.some((s) => s.id === serviceId)) {
      throw new Error(`no service "${serviceId}"`);
    }
    this.writeKey(serviceId, key);
    // Same model, new key: the Herder must be rebuilt to use it.
    this.herderRef = undefined;
    await this.applyModels();
    return this.models();
  }

  async chooseModel(role: ModelRole, ref: ModelRef | null): Promise<ModelsView> {
    this.saveSettings(chooseModel(this.settings(), role, ref ?? undefined));
    await this.applyModels();
    return this.models();
  }

  async testModel(ref: ModelRef): Promise<ModelTest> {
    const service = this.settings().services.find((s) => s.id === ref.serviceId);
    if (service === undefined) return { ok: false, message: `no service "${ref.serviceId}"` };
    try {
      if (!serviceReady(service, this.opts.secrets, this.opts.env) && isSubscription(service)) {
        return { ok: false, message: `service "${service.id}" is not signed in` };
      }
      return await testModel(
        resolveModel(service, ref.model),
        serviceKey(service, this.opts.secrets, this.opts.env),
        undefined,
        requestStream(this.opts.secrets, () => this.settings().services),
      );
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
  }

  subscriptions(): SubscriptionView[] {
    return subscriptionProviders();
  }

  startLogin(provider: string, serviceId: string, name?: string): LoginView {
    const vendor = subscriptionProviders().find((p) => p.provider === provider);
    if (vendor === undefined) throw new Error(`cannot sign in to "${provider}"`);
    const id = serviceId.trim();
    if (id === "") throw new Error("service id is empty");
    const other = this.settings().services.find((s) => s.id === id);
    if (other !== undefined && (!isSubscription(other) || other.provider !== provider)) {
      throw new Error(`service "${id}" already exists`);
    }
    this.loginRun?.cancel();
    const run = new LoginRun({
      serviceId: id,
      provider,
      run: (interaction) => loginsFor(this.opts.secrets).login(id, provider, interaction),
      done: async (models) => {
        const keep = other?.models.filter((m) => models.includes(m)) ?? [];
        await this.putService({
          id,
          name: name?.trim() || other?.name || vendor.name,
          kind: "builtin",
          provider,
          auth: "subscription",
          models: keep.length > 0 ? keep : models,
        });
        // Same service, new account: the Herder must ask with the new sign-in.
        this.herderRef = undefined;
        await this.applyModels();
      },
      changed: (data) => this.emit({ topic: "login", data }),
    });
    this.loginRun = run;
    run.start();
    return run.view();
  }

  answerLogin(id: string, value: string): LoginView {
    const run = this.currentLogin(id);
    run.answer(value);
    return run.view();
  }

  cancelLogin(id: string): LoginView {
    const run = this.currentLogin(id);
    run.cancel();
    return run.view();
  }

  private currentLogin(id: string): LoginRun {
    if (this.loginRun?.id !== id) throw new Error("no such sign-in");
    return this.loginRun;
  }

  async probeModels(target: ProbeTarget): Promise<ModelProbe> {
    let saved: ModelService | undefined;
    if (target.serviceId !== undefined) {
      saved = this.settings().services.find((s) => s.id === target.serviceId);
      if (saved === undefined) return { ok: false, message: `no service "${target.serviceId}"` };
      if (saved.kind !== "openai-compatible") {
        return { ok: false, message: `service "${saved.id}" has a built-in model list` };
      }
    }
    const baseUrl = target.baseUrl ?? saved?.baseUrl;
    if (baseUrl === undefined || baseUrl.trim() === "") return { ok: false, message: "no address" };
    const typed = target.key?.trim();
    const key =
      typed !== undefined && typed !== ""
        ? typed
        : saved === undefined
          ? undefined
          : serviceKey(saved, this.opts.secrets, this.opts.env);
    const api = target.api ?? saved?.api;
    return probeModels({
      baseUrl,
      ...(api === undefined ? {} : { api }),
      ...(key === undefined ? {} : { key }),
      ...(this.opts.fetch === undefined ? {} : { fetch: this.opts.fetch }),
    });
  }

  foundServices(): FoundServicesView {
    if (this.found === undefined) return this.findServices();
    return this.foundView();
  }

  findServices(): FoundServicesView {
    const env = this.opts.env ?? process.env;
    this.found = {
      scan: findServices(this.opts.userHome ?? homedir(), env),
      at: new Date().toISOString(),
    };
    return this.foundView();
  }

  async addFoundService(id: string): Promise<ModelsView> {
    const found = this.found?.scan.services.find((s) => s.id === id);
    if (found === undefined) throw new Error("this service is no longer in the list; look again");
    const settings = this.settings();
    const have = alreadyAdded(found, settings.services, this.opts.secrets, this.opts.env);
    if (have !== undefined) throw new Error(`already added as "${have.name}"`);
    let models = found.models;
    if (models.length === 0 && found.kind === "openai-compatible" && found.baseUrl !== undefined) {
      const probe = await probeModels({
        baseUrl: found.baseUrl,
        key: found.key,
        ...(found.api === undefined ? {} : { api: found.api }),
        ...(this.opts.fetch === undefined ? {} : { fetch: this.opts.fetch }),
      });
      if (!probe.ok) throw new Error(`could not list its models: ${probe.message}`);
      // A gateway listing hundreds of models gets one ticked; the owner ticks the rest on its card.
      const ids = probe.models.map((m) => m.id);
      models = ids.length <= FOUND_PROBE_KEEP ? ids : ids.slice(0, 1);
    }
    if (models.length === 0 && found.provider !== undefined) {
      // A provider pi-ai knows, found without a model: its first listed one, as Pi would pick.
      const first = builtinProviders().find((p) => p.provider === found.provider)?.models[0]?.id;
      if (first !== undefined) models = [first];
    }
    if (models.length === 0) throw new Error("no models found for this service");
    const service: ModelService = {
      id: serviceIdFor(found, new Set(settings.services.map((s) => s.id))),
      name: found.name,
      kind: found.kind,
      models,
    };
    if (found.provider !== undefined) service.provider = found.provider;
    if (found.baseUrl !== undefined) service.baseUrl = found.baseUrl;
    if (found.api !== undefined) service.api = found.api;
    this.log(`[models] added ${service.id} found in ${found.sources.join(", ")}`);
    return this.putService(service, found.key);
  }

  hideFoundService(id: string): FoundServicesView {
    const found = this.found?.scan.services.find((s) => s.id === id);
    if (found === undefined) throw new Error("this service is no longer in the list; look again");
    const config = this.config();
    const hidden = new Set(config.foundHidden ?? []);
    hidden.add(foundMark(found));
    writeConfig(this.opts.home, { ...config, foundHidden: [...hidden] });
    return this.foundView();
  }

  showFoundServices(): FoundServicesView {
    const { foundHidden: _, ...config } = this.config();
    writeConfig(this.opts.home, config);
    return this.foundView();
  }

  private foundView(): FoundServicesView {
    const found = this.found;
    const hiddenMarks = new Set(this.config().foundHidden ?? []);
    if (found === undefined) return { services: [], problems: [], hidden: 0 };
    const services = this.settings().services;
    const shown = found.scan.services.filter((s) => !hiddenMarks.has(foundMark(s)));
    return {
      at: found.at,
      hidden: found.scan.services.length - shown.length,
      services: shown.map((s) => {
        const have = alreadyAdded(s, services, this.opts.secrets, this.opts.env);
        return {
          id: s.id,
          name: s.name,
          sources: s.sources,
          kind: s.kind,
          ...(s.provider === undefined ? {} : { provider: s.provider }),
          ...(s.baseUrl === undefined ? {} : { baseUrl: s.baseUrl }),
          ...(s.api === undefined ? {} : { api: s.api }),
          models: s.models,
          keyHint: keyHint(s.key),
          ...(have === undefined ? {} : { added: { id: have.id, name: have.name } }),
        };
      }),
      problems: found.scan.problems,
    };
  }

  private writeKey(serviceId: string, key: string): void {
    const account = modelKeyAccount(serviceId);
    if (key.trim() === "") this.opts.secrets.delete(account);
    else this.opts.secrets.set(account, key.trim());
  }

  setupState(): SetupState {
    return this.setup;
  }

  private checkSwitch(): void {
    const { tasks, items } = this.tasks();
    if (items.length || tasks.some((t) => !["done", "failed"].includes(t.stage))) {
      throw new Error("请先完成或停止当前任务，再切换消息渠道");
    }
  }

  async setupLocal(): Promise<HostStatus> {
    this.cancelSetup();
    const config = this.config();
    if (config.channel?.channelId === LOCAL && this.connected) return this.status();
    this.checkSwitch();
    writeConfig(this.opts.home, withLocalBinding(config));
    return this.reconnect();
  }

  setupFeishu(): SetupState {
    this.checkSwitch();
    const run = ++this.setupRun;
    this.setSetup({ phase: "starting" });
    const config = this.config();
    const channel = this.opts.createChannel(config.locale ?? DEFAULT_LOCALE);
    const ui: SetupUI = {
      showQrCode: (url, expiresInSeconds) => {
        void QRCode.toDataURL(url, { width: 320, margin: 1 }).then((qrDataUrl) => {
          if (run !== this.setupRun) return;
          this.setSetup({
            phase: "waiting-scan",
            qrDataUrl,
            url,
            expiresAt: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
          });
        });
      },
      showStatus: (status) => {
        if (run !== this.setupRun) return;
        if (status === "waiting-confirm" || status === "verifying") {
          this.setSetup({ ...this.setup, phase: status });
        }
      },
    };
    void channel
      .setup(ui)
      .then(async (binding) => {
        if (run !== this.setupRun) return;
        this.checkSwitch();
        writeConfig(this.opts.home, { ...this.config(), channel: binding });
        this.log(`[setup] bound to ${binding.data.appId ?? binding.channelId}`);
        this.setSetup({ phase: "connected" });
        await this.restartHerd();
      })
      .catch((error: Error) => {
        if (run !== this.setupRun) return;
        this.setSetup({ phase: "failed", error: error.message });
      });
    return this.setup;
  }

  cancelSetup(): SetupState {
    this.setupRun++;
    this.setSetup({ phase: "idle" });
    return this.setup;
  }

  private setSetup(state: SetupState): void {
    this.setup = state;
    this.emit({ topic: "setup", data: state });
  }

  updateSettings(patch: SettingsPatch): HostStatus {
    const config = this.config();
    const next: CliConfig = { ...config };
    if (patch.mode !== undefined) {
      if (patch.mode !== "observe" && patch.mode !== "assist") {
        throw new Error(`mode must be observe or assist, not "${patch.mode}"`);
      }
      next.mode = patch.mode as Mode;
      this.herd?.setMode(patch.mode);
    }
    if (patch.keepAwake !== undefined) next.keepAwake = patch.keepAwake;
    if (patch.herderWindow !== undefined) {
      if (!(HERDER_WINDOWS as readonly number[]).includes(patch.herderWindow)) {
        throw new Error(`herderWindow must be one of ${HERDER_WINDOWS.join(", ")}`);
      }
      next.herderWindow = patch.herderWindow;
    }
    if (patch.mailboxDigestHour !== undefined) {
      if (
        typeof patch.mailboxDigestHour !== "number" ||
        !Number.isInteger(patch.mailboxDigestHour) ||
        patch.mailboxDigestHour < 0 ||
        patch.mailboxDigestHour > 23
      ) {
        throw new Error("mailboxDigestHour must be an integer between 0 and 23");
      }
      next.mailboxDigestHour = patch.mailboxDigestHour;
    }
    if (patch.pet !== undefined) {
      const pet: PetSettings = { ...petSettings(config), ...patch.pet };
      for (const key of ["on", "notify", "sound", "overFullscreen", "suggest", "roam"] as const) {
        if (typeof pet[key] !== "boolean") throw new Error(`pet.${key} must be true or false`);
      }
      if (!PET_FIGURES.includes(pet.figure)) {
        throw new Error(`pet.figure must be one of ${PET_FIGURES.join(", ")}`);
      }
      if (
        typeof pet.quietHours !== "string" ||
        !(pet.quietHours === "" || QUIET_HOURS.test(pet.quietHours))
      ) {
        throw new Error('pet.quietHours must be "HH:MM-HH:MM" or ""');
      }
      if (
        typeof pet.quietUntil !== "string" ||
        !(pet.quietUntil === "" || !Number.isNaN(Date.parse(pet.quietUntil)))
      ) {
        throw new Error('pet.quietUntil must be a time or ""');
      }
      for (const key of ["talkKey", "approveKey"] as const) {
        const value = pet[key];
        if (typeof value !== "string" || !(value === "" || isPetShortcut(value))) {
          throw new Error(`pet.${key} must be a shortcut like CommandOrControl+Shift+Y, or ""`);
        }
      }
      if (pet.talkKey !== "" && pet.talkKey === pet.approveKey) {
        throw new Error("pet.talkKey and pet.approveKey must be different shortcuts");
      }
      if (!PET_ON_TOP.includes(pet.onTop)) {
        throw new Error(`pet.onTop must be one of ${PET_ON_TOP.join(", ")}`);
      }
      next.pet = pet;
    }
    if (patch.obsidianVault !== undefined) {
      const vault = patch.obsidianVault.trim().replace(/^~(?=[/\\]|$)/, homedir());
      if (vault === "") delete next.obsidianVault;
      else if (!existsSync(vault)) throw new Error(`没有这个文件夹：${vault}`);
      else next.obsidianVault = vault;
    }
    writeConfig(this.opts.home, next);
    this.emitStatus();
    if (patch.mailboxDigestHour !== undefined) {
      this.emit({ topic: "mailbox", data: this.mailbox() });
    }
    return this.status();
  }

  private placement(): TierPlacement {
    const services = this.settings().services;
    const names = [...new Set(services.flatMap((s) => s.models))];
    const saved = this.config().modelTiers;
    // Plan 018 saved `service/model` refs; read those as the model name.
    const ids = new Set(services.map((s) => s.id));
    const asName = (entry: string) => {
      if (names.includes(entry)) return entry;
      const slash = entry.indexOf("/");
      return slash > 0 && ids.has(entry.slice(0, slash)) ? entry.slice(slash + 1) : entry;
    };
    const normalized =
      saved === undefined
        ? undefined
        : Object.fromEntries(TIERS.map((t) => [t, (saved[t] ?? []).map(asName)]));
    return placeModels(names, normalized);
  }

  modelTiers(): ModelTiersView {
    const services = this.settings().services;
    const placement = this.placement();
    const tiers = {} as ModelTiersView["tiers"];
    for (const tier of TIERS) {
      tiers[tier] = placement[tier].map(({ model, auto }) => ({
        model,
        services: services.filter((s) => s.models.includes(model)).map((s) => s.name),
        auto,
      }));
    }
    return { tiers, custom: this.config().modelTiers !== undefined };
  }

  /**
   * After `failed` broke a task before it acted: Codex and Claude Code hand the same model to Pi
   * (ADR 0031, 0069);
   * otherwise the next model in fallback order that answers (ADR 0030), in the agent that model
   * gets.
   */
  private async nextModel(
    profileId: string,
    failed: string,
    tried: readonly string[],
  ): Promise<{ profileId: string; model: string } | undefined> {
    const ids = this.profileList.map((p) => p.id);
    if ((profileId === "codex" || profileId === "claude") && ids.includes("pi")) {
      this.agentDown(profileId);
      return { profileId: "pi", model: failed };
    }
    this.modelChecks.set(failed, {
      result: { ok: false, message: "failed in a task" },
      until: Date.now() + 120_000,
    });
    const choices = modelChoices(this.settings(), ids);
    const auto = profileId === "pi" || profileId === "codex" || profileId === "claude";
    for (const ref of fallbackOrder(
      choices,
      failed,
      auto ? undefined : profileId,
      this.placement(),
    )) {
      if (tried.includes(ref)) continue;
      if ((await this.checkModel(ref)).ok) {
        const runners = choices.find((c) => c.ref === ref)?.agents;
        return {
          profileId: auto ? agentForModel(ref, ids, profileId === "claude", runners) : profileId,
          model: ref,
        };
      }
    }
    return undefined;
  }

  /** Test calls by ref: a working model is trusted for 10 minutes, a failing one for 2. */
  private async checkModel(ref: string): Promise<{ ok: true } | { ok: false; message: string }> {
    const now = Date.now();
    const cached = this.modelChecks.get(ref);
    if (cached !== undefined && cached.until > now) return cached.result;
    const slash = ref.indexOf("/");
    const r = await this.testModel({ serviceId: ref.slice(0, slash), model: ref.slice(slash + 1) });
    const result = r.ok ? ({ ok: true } as const) : { ok: false as const, message: r.message };
    this.modelChecks.set(ref, { result, until: now + (r.ok ? 600_000 : 120_000) });
    return result;
  }

  setModelTiers(tiers: Record<Tier, string[]> | null): ModelTiersView {
    const next: CliConfig = { ...this.config() };
    if (tiers === null) delete next.modelTiers;
    else {
      const clean: Record<Tier, string[]> = { strong: [], balanced: [], fast: [] };
      for (const tier of TIERS) {
        const list = tiers[tier];
        if (!Array.isArray(list)) throw new Error(`tier "${tier}" must be a list of models`);
        clean[tier] = list.filter((r): r is string => typeof r === "string");
      }
      next.modelTiers = clean;
    }
    writeConfig(this.opts.home, next);
    return this.modelTiers();
  }
}

/** A found gateway listing more models than this gets none ticked; the owner picks. */
const FOUND_PROBE_KEEP = 30;

function cleanService(s: ModelService): ModelService {
  const base: ModelService = {
    id: s.id.trim(),
    name: s.name.trim(),
    kind: s.kind,
    models: s.models.map((m) => m.trim()).filter((m) => m !== ""),
  };
  if (s.kind === "builtin" && s.provider !== undefined) base.provider = s.provider;
  if (s.kind === "builtin" && s.auth === "subscription") base.auth = "subscription";
  if (s.kind === "openai-compatible" && s.baseUrl !== undefined) base.baseUrl = s.baseUrl.trim();
  if (s.kind === "openai-compatible" && s.api === "anthropic-messages") base.api = s.api;
  return base;
}

/** The pet settings with defaults filled in; an unknown figure falls back to the default. */
function isProfileField(field: string): field is ProfileFieldName {
  return (PROFILE_FIELD_NAMES as readonly string[]).includes(field);
}

/** 「称呼：火哥」 → 「火哥」. */
function profileValue(abstract: string): string {
  return abstract.slice(abstract.search(/[：:]/) + 1).trim();
}

/** Sets or clears one field of the owner's profile card as the owner's own edit (ADR 0091). */
function writeProfileField(memory: MemoryStore, field: ProfileFieldName, value: string): void {
  const meta = { actor: "owner", source: "owner_edit" } as const;
  if (value === "") {
    const old = memory.list({ kinds: ["profile"] }).find((r) => profileField(r.abstract) === field);
    if (old !== undefined) memory.write([{ op: "remove", id: old.id }], meta);
    return;
  }
  memory.write([{ op: "add", kind: "profile", abstract: `${field}：${value}` }], meta);
}

export function inDreamQuietHours(hours: string, now: Date): boolean | undefined {
  if (!QUIET_HOURS.test(hours)) return undefined;
  const from = hours.slice(0, 5);
  const to = hours.slice(6);
  const time = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  return from <= to ? time >= from && time < to : time >= from || time < to;
}

function petSettings(config: CliConfig): PetSettings {
  const saved = config.pet ?? {};
  const figure: PetFigure = PET_FIGURES.includes(saved.figure as PetFigure)
    ? (saved.figure as PetFigure)
    : DEFAULT_PET.figure;
  const flag = (key: "on" | "notify" | "sound" | "overFullscreen" | "suggest" | "roam") =>
    typeof saved[key] === "boolean" ? (saved[key] as boolean) : DEFAULT_PET[key];
  const quietHours =
    typeof saved.quietHours === "string" && QUIET_HOURS.test(saved.quietHours)
      ? saved.quietHours
      : DEFAULT_PET.quietHours;
  const quietUntil =
    typeof saved.quietUntil === "string" && !Number.isNaN(Date.parse(saved.quietUntil))
      ? saved.quietUntil
      : DEFAULT_PET.quietUntil;
  const key = (name: "talkKey" | "approveKey") => {
    const value = saved[name];
    return typeof value === "string" && (value === "" || isPetShortcut(value))
      ? value
      : DEFAULT_PET[name];
  };
  return {
    on: flag("on"),
    figure,
    notify: flag("notify"),
    sound: flag("sound"),
    quietHours,
    quietUntil,
    talkKey: key("talkKey"),
    approveKey: key("approveKey"),
    onTop: PET_ON_TOP.includes(saved.onTop as PetOnTop)
      ? (saved.onTop as PetOnTop)
      : DEFAULT_PET.onTop,
    overFullscreen: flag("overFullscreen"),
    suggest: flag("suggest"),
    roam: flag("roam"),
  };
}

/** Letters shown on the 信箱 page. */
export const MAILBOX_LETTERS_SHOWN = 300;

/** The 信箱 page: sources and the newest letters, each with its source's name (ADR 0099). */
export function mailboxView(box: Mailbox | undefined, digestHour = DIGEST_HOUR): MailboxView {
  const every = Object.fromEntries(
    MAILBOX_KINDS.map((k) => [k, { min: MAILBOX_EVERY_MIN[k], default: MAILBOX_EVERY_DEFAULT[k] }]),
  ) as Record<MailboxKind, { min: number; default: number }>;
  if (box === undefined) return { on: false, sources: [], letters: [], every, digestHour };
  const sources: MailboxSourceView[] = box.list().map((s) => {
    const nextAt = s.kind === "timer" ? box.nextAt(s) : undefined;
    return nextAt === undefined ? s : { ...s, nextAt };
  });
  const byId = new Map(sources.map((s) => [s.id, s]));
  const letters: MailboxLetterView[] = [];
  for (const l of box.letters(MAILBOX_LETTERS_SHOWN)) {
    const s = byId.get(l.sourceId);
    if (s === undefined) continue;
    letters.push({ ...l, source: s.name, kind: s.kind });
  }
  return { on: true, sources, letters, every, digestHour };
}
