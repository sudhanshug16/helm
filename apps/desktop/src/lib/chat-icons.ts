import type { Task, Thread } from "@helm/protocol";
import {
  Agreement01Icon, Airplane01Icon, AnchorIcon, ApiIcon, Apple01Icon, Atom02Icon,
  Baby01Icon, BankIcon, Basketball01Icon, BeachIcon, Bicycle01Icon, BirthdayCakeIcon,
  Bitcoin01Icon, BoatIcon, BookOpen01Icon, Bookmark01Icon, Briefcase01Icon, BrowserIcon,
  Bug02Icon, Calculator01Icon, Calendar03Icon, Camera01Icon, Car01Icon, CatIcon,
  ChartIncreaseIcon, ChartLineData01Icon, ChefHatIcon, ChipIcon, Clock01Icon, CloudIcon,
  Coffee01Icon, CompassIcon, ComputerTerminal01Icon, Contact01Icon, ContainerIcon, CpuIcon,
  CreditCardIcon, CricketBatIcon, CubeIcon, Cursor01Icon, CustomerSupportIcon, DashboardSquare01Icon,
  DatabaseIcon, DeliveryTruck01Icon, DiamondIcon, Dollar01Icon, Download01Icon, Dumbbell01Icon,
  EnergyIcon, FavouriteIcon, File01Icon, FilterHorizontalIcon, Flag01Icon, FlashIcon,
  Folder01Icon, FootballIcon, GameController01Icon, GiftIcon, GitBranchIcon, GitCommitIcon,
  GitPullRequestIcon, GithubIcon, GlassesIcon, Globe02Icon, GraduationScrollIcon, GridViewIcon,
  HeadphonesIcon, HeartCheckIcon, Home01Icon, Hotel01Icon, Idea01Icon, Image01Icon,
  InstagramIcon, Invoice01Icon, KanbanIcon, Key01Icon, KeyboardIcon, LanguageSkillIcon,
  LaptopIcon, Layers01Icon, Leaf01Icon, Link01Icon, Linkedin01Icon, LockPasswordIcon,
  Luggage01Icon, Mail01Icon, MailSend01Icon, MapsIcon, Medicine01Icon, Megaphone01Icon,
  Message01Icon, Mic01Icon, Money01Icon, MountainIcon, MusicNote01Icon, NewsIcon,
  Note01Icon, Notification01Icon, OfficeIcon, PackageIcon, PaintBoardIcon, PaintBrush01Icon,
  PaletteIcon, PenTool01Icon, PencilEdit02Icon, Pizza01Icon, Plant01Icon, PlugSocketIcon,
  Presentation01Icon, PuzzleIcon, QrCodeIcon, ReceiptDollarIcon, Restaurant01Icon, RoboticIcon,
  Rocket01Icon, RunningShoesIcon, Search01Icon, ServerStack01Icon, Settings01Icon, Shield01Icon,
  ShoppingCart01Icon, SidebarLeftIcon, SlackIcon, SleepingIcon, SmartPhone01Icon, Sofa01Icon,
  SourceCodeIcon, StarIcon, Store01Icon, Sun03Icon, TShirtIcon, Target01Icon,
  Task01Icon, TeaIcon, TeacherIcon, Telescope01Icon, TestTube01Icon, Ticket01Icon,
  Train01Icon, Upload01Icon, UserAdd01Icon, UserGroupIcon, Video01Icon, VideoReplayIcon,
  Wallet01Icon, Watch01Icon, WebDesign01Icon, WhatsappIcon, Wifi01Icon, Yoga01Icon,
  YoutubeIcon,

} from "@hugeicons/core-free-icons";
import { chatLabel } from "./chat-list";

// Named imports let Rollup discard the rest of the pack. Match whole words so "api" never matches "capital".
const topics: [typeof Bug02Icon, string][] = [
  [Bug02Icon, "bug bugs debug debugging error errors crash crashes fix fixes regression failing broken"],
  [Rocket01Icon, "deploy deployment release launch rollout ship shipping production"],
  [SourceCodeIcon, "code coding refactor implementation programming function typescript javascript python rust"],
  [GitPullRequestIcon, "pull pr review diff merge"],
  [GitBranchIcon, "branch branches rebase checkout worktree"],
  [GitCommitIcon, "commit commits changelog"],
  [GithubIcon, "github repository repo git"],
  [ApiIcon, "api endpoint request rest graphql webhook"],
  [DatabaseIcon, "database sql postgres sqlite query migration schema"],
  [ServerStack01Icon, "server backend hosting infrastructure daemon"],
  [CloudIcon, "cloud aws azure gcp bucket"],
  [ContainerIcon, "docker container kubernetes pod"],
  [ComputerTerminal01Icon, "terminal shell cli command bash scripts script"],
  [TestTube01Icon, "test tests testing coverage qa spec specs"],
  [Shield01Icon, "security privacy secure audit vulnerability permissions"],
  [Key01Icon, "key token oauth authentication credentials login auth"],
  [LockPasswordIcon, "password lock encryption"],
  [Wifi01Icon, "wifi internet connectivity network dns"],
  [Globe02Icon, "domain website web homepage site"],
  [BrowserIcon, "browser chrome chromium safari firefox"],
  [WebDesign01Icon, "frontend html css layout responsive tailwind"],
  [SmartPhone01Icon, "mobile phone ios android iphone"],
  [LaptopIcon, "laptop macbook desktop linux macos windows"],
  [CpuIcon, "cpu performance latency speed profile optimize slow"],
  [ChipIcon, "ai llm model models inference gpt claude codex"],
  [RoboticIcon, "bot agent agents assistant automation automations"],
  [Settings01Icon, "settings preferences config configuration setup"],
  [PlugSocketIcon, "extension plugin integration extensions plugins"],
  [Download01Icon, "download install installer update upgrade"],
  [Upload01Icon, "upload import export attachments attachment"],
  [PackageIcon, "package dependency dependencies bundle npm"],
  [ChartLineData01Icon, "analytics metrics data statistics report reporting trend"],
  [DashboardSquare01Icon, "dashboard dashboards monitoring"],
  [Notification01Icon, "alert notification notifications reminder reminders"],
  [Search01Icon, "search find lookup"],
  [FilterHorizontalIcon, "filter sort filters"],
  [SidebarLeftIcon, "sidebar navigation tabs tab"],
  [Cursor01Icon, "cursor pointer click mouse shortcuts"],
  [KeyboardIcon, "keyboard hotkeys"],
  [PaletteIcon, "design colors colour color theme palette branding ui ux"],
  [PaintBrush01Icon, "art painting illustration draw drawing"],
  [PenTool01Icon, "vector logo icon icons graphics svg"],
  [Image01Icon, "image images photo photos picture pictures screenshot"],
  [Camera01Icon, "camera photography"],
  [Video01Icon, "video film movie movies recording animation"],
  [MusicNote01Icon, "music song songs playlist"],
  [HeadphonesIcon, "headphones podcast audio sound"],
  [Mic01Icon, "microphone voice speech dictation"],
  [GameController01Icon, "game games gaming"],
  [BookOpen01Icon, "book books reading read"],
  [GraduationScrollIcon, "school study learn learning education tutorial lessons course"],
  [TeacherIcon, "teacher lecture training lesson"],
  [LanguageSkillIcon, "translate language translation hindi english"],
  [Calculator01Icon, "math maths calculate calculation calculator"],
  [Atom02Icon, "science physics research experiment experiments"],
  [Idea01Icon, "ideas idea brainstorm brainstorming concept"],
  [PencilEdit02Icon, "edit revise rewrite copywriting draft writing write"],
  [File01Icon, "file files document documents docs pdf"],
  [Note01Icon, "note notes summarize summary transcript minutes"],
  [Folder01Icon, "folder directory storage archive"],
  [Link01Icon, "link links url urls"],
  [Bookmark01Icon, "bookmark bookmarks favorites"],
  [Mail01Icon, "email emails mail inbox newsletter gmail"],
  [MailSend01Icon, "send reply outreach invitation"],
  [Message01Icon, "messages messaging chat conversation conversations"],
  [SlackIcon, "slack"],
  [WhatsappIcon, "whatsapp"],
  [Linkedin01Icon, "linkedin"],
  [YoutubeIcon, "youtube"],
  [InstagramIcon, "instagram social"],
  [Megaphone01Icon, "marketing campaign promotion ads advertising"],
  [NewsIcon, "news headlines"],
  [Presentation01Icon, "presentation slides pitch deck"],
  [Briefcase01Icon, "work business job jobs portfolio"],
  [OfficeIcon, "office company startup enterprise organization"],
  [UserGroupIcon, "team people members colleagues"],
  [UserAdd01Icon, "hiring hire candidate interview recruiting"],
  [Contact01Icon, "contacts contact customer client customers"],
  [Agreement01Icon, "contract agreement legal terms"],
  [Task01Icon, "task tasks checklist todo todos"],
  [KanbanIcon, "board kanban sprint tickets backlog"],
  [Target01Icon, "goals goal strategy roadmap objectives planning"],
  [Calendar03Icon, "calendar schedule date event events"],
  [Clock01Icon, "time timezone timing timer"],
  [VideoReplayIcon, "meeting meetings conference zoom call calls"],
  [CustomerSupportIcon, "support help service feedback"],
  [Store01Icon, "store shop ecommerce product products"],
  [ShoppingCart01Icon, "shopping buy purchase cart orders"],
  [DeliveryTruck01Icon, "delivery courier shipping shipment logistics"],
  [Money01Icon, "money cash income salary payment payments"],
  [Wallet01Icon, "wallet budget expenses spending savings"],
  [CreditCardIcon, "credit debit card cards"],
  [BankIcon, "bank banking loan mortgage"],
  [Invoice01Icon, "invoice invoices billing subscription subscriptions"],
  [ReceiptDollarIcon, "tax taxes receipt receipts accounting refund"],
  [ChartIncreaseIcon, "finance investment investments trading stocks market revenue"],
  [Bitcoin01Icon, "bitcoin crypto ethereum"],
  [Dollar01Icon, "dollar price prices pricing cost costs"],
  [Airplane01Icon, "flights flight plane airport airline"],
  [Luggage01Icon, "travel trip vacation holiday itinerary journey"],
  [Hotel01Icon, "hotel accommodation booking reservation"],
  [MapsIcon, "map maps location address route directions"],
  [Car01Icon, "car drive driving vehicle taxi"],
  [Train01Icon, "train transit railway"],
  [Bicycle01Icon, "bike cycling bicycle"],
  [BoatIcon, "boat cruise"],
  [Sun03Icon, "weather forecast sun"],
  [MountainIcon, "mountain mountains hiking camping outdoors"],
  [BeachIcon, "beach ocean sea"],
  [Restaurant01Icon, "food dining lunch dinner breakfast restaurant"],
  [ChefHatIcon, "cooking cook recipe recipes kitchen"],
  [Pizza01Icon, "pizza"],
  [Coffee01Icon, "coffee cafe"],
  [TeaIcon, "tea"],
  [Apple01Icon, "fruit nutrition diet groceries"],
  [BirthdayCakeIcon, "birthday cake celebration"],
  [GiftIcon, "gift presents"],
  [Home01Icon, "home house housing apartment rent"],
  [Sofa01Icon, "furniture interior room decor"],
  [Plant01Icon, "plants gardening garden"],
  [Leaf01Icon, "environment climate sustainability nature"],
  [EnergyIcon, "electricity power battery energy"],
  [HeartCheckIcon, "health medical doctor healthcare"],
  [Medicine01Icon, "medicine medication pharmacy"],
  [Dumbbell01Icon, "gym exercise workout fitness training"],
  [RunningShoesIcon, "run running marathon sports"],
  [FootballIcon, "football soccer"],
  [Basketball01Icon, "basketball"],
  [CricketBatIcon, "cricket"],
  [Yoga01Icon, "yoga meditation mindfulness relaxation"],
  [SleepingIcon, "sleep rest night"],
  [Baby01Icon, "baby kids child children"],
  [FavouriteIcon, "love family relationship"],
  [CatIcon, "pets pet dog cat"],
  [TShirtIcon, "clothes clothing fashion shirt"],
  [GlassesIcon, "glasses eyewear"],
  [Watch01Icon, "watch watches"],
  [Ticket01Icon, "ticket concert show"],
  [PuzzleIcon, "puzzle challenge problem"],
  [StarIcon, "stars rating reviews"],
  [CompassIcon, "explore discovery guide"],
  [AnchorIcon, "helm"],
  [Flag01Icon, "priority milestone"],
  [Layers01Icon, "layers stack"],
  [CubeIcon, "prototype demo sandbox"],
  [PaintBoardIcon, "canvas sketch"],
  [GridViewIcon, "grid table spreadsheet excel"],
  [QrCodeIcon, "barcode qr"],
  [FlashIcon, "speed fast quick"],
  [DiamondIcon, "premium jewelry luxury"],
  [Telescope01Icon, "astronomy space"],
];

const keywords = new Map<string, number>();
topics.forEach(([, words], index) => {
  for (const word of words.split(" ")) if (!keywords.has(word)) keywords.set(word, index);
});

const tints = ["blue", "mint", "peach", "lilac", "gold", "rose", "cyan", "sage"];
const capacity = topics.length * tints.length;
function hash(text: string): number {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  return value >>> 0;
}

export function preferredChatIcon(id: string, title: string) {
  const seed = hash(id);
  const matches = title.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const topic = matches.map((word) => keywords.get(word)).find((index) => index !== undefined);
  return (topic ?? Math.floor(seed / tints.length) % topics.length) * tints.length + seed % tints.length;
}

/** The default is shared with sleeping tabs. A loaded page can raise contrast on dark selections. */
const faviconTints: Record<string, string> = {
  blue: "#5b86d8", mint: "#2f9c84", peach: "#cf7448", lilac: "#8f78d2", gold: "#ac8424", rose: "#c96a90", cyan: "#3a94b3", sage: "#74973f",
};

const darkFaviconTints: Record<string, string> = {
  blue: "#a8ceff", mint: "#86dfc6", peach: "#ffbe97", lilac: "#cdbbff", gold: "#f3d286", rose: "#ffb4cf", cyan: "#96dcf6", sage: "#bddd95",
};

const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** The chat's glyph as a standalone SVG, for a browser tab's icon. */
export function chatIconSvg(slot: number, dark = false): string {
  const { nodes, tint } = chatArtwork(slot);
  const color = (dark ? darkFaviconTints : faviconTints)[tint]!;
  const body = nodes.map(([tag, attrs]) => `<${tag} ${Object.entries(attrs)
    .filter(([name]) => name !== "key").map(([name, value]) => `${kebab(name)}="${name === "strokeWidth" ? 2 : value}"`).join(" ")}/>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24" fill="none" color="${color}">${body}</svg>`
    .replaceAll("currentColor", color);
}

export const chatIconTopics = () => topics;

export function chatArtwork(slot: number) {
  const index = Math.floor(slot / tints.length);
  return { index, nodes: topics[index]![0], tint: tints[slot % tints.length]! };
}

type Choice = { title: string; slot: number };

/** Share choices across every sort, filter and split. Keep established choices on title edits
 * or refreshes, and give collisions other tints of the same glyph first. */
export function createChatIconResolver() {
  let previous = new Map<string, Choice>();
  let lastThreads: readonly Thread[] | undefined;
  let lastTasks: readonly Task[] | undefined;
  return (threads: readonly Thread[], tasks: readonly Task[]) => {
    if (threads === lastThreads && tasks === lastTasks) return previous;
    const choices = new Map<string, Choice>();
    const occupied = new Set<number>();
    const taskById = new Map(tasks.map((task) => [task.id, task]));
    const pending: { id: string; title: string; createdAt: string }[] = [];
    for (const thread of threads) {
      if (thread.handoff || thread.kind === "system_internal") continue;
      const task = thread.taskId ? taskById.get(thread.taskId) : undefined;
      const { title } = chatLabel(thread, undefined, task);
      const old = previous.get(thread.id);
      if (old && old.title === title) {
        choices.set(thread.id, old);
        occupied.add(old.slot);
      } else pending.push({ id: thread.id, title, createdAt: thread.createdAt });
    }
    pending.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    for (const { id, title } of pending) {
      const first = preferredChatIcon(id, title);
      let slot = first;
      if (occupied.size < capacity) {
        for (let i = 1; occupied.has(slot); i++) {
          const glyph = Math.floor(first / tints.length) + Math.floor(i / tints.length);
          slot = (glyph * tints.length + (first + i) % tints.length) % capacity;
        }
      }
      choices.set(id, { title, slot });
      occupied.add(slot);
    }
    previous = choices;
    lastThreads = threads;
    lastTasks = tasks;
    return choices;
  };
}
