import type { SettingsResponse, UploadResponse } from "@api";
import { CameraIcon, CheckIcon, CopyIcon, FileUpIcon, Loader2Icon, MailIcon, UploadIcon, type LucideIcon } from "lucide-react";
import { Link } from "react-router";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { api, ApiError, notifyChanged, useApi } from "@/lib/api";
import { cn } from "@/lib/utils";

type Upload = {
  /** While an upload runs: the files sent so far, the files picked in all, and the one being sent now. */
  progress: { done: number; total: number; name: string } | null;
  /** Set while files are dragged over the page; `count` is 0 when the browser does not say how many. */
  drag: { count: number } | null;
  pick: (camera?: boolean) => void;
};

const UploadContext = createContext<Upload | null>(null);
const MAX_UPLOAD_BYTES = 5_000_000; // MAX_FILE_BYTES in src/env.ts

function useUpload() {
  const upload = useContext(UploadContext);
  if (!upload) throw new Error("useUpload outside UploadProvider");
  return upload;
}

/**
 * The upload state for the whole app: the file pickers, a drop target on the whole page, and the queue. Each file
 * is its own request and its own receipt, one after another, so one refused file does not stop the rest. Files
 * picked or dropped during an upload join the queue.
 */
export function UploadProvider({ children }: { children: ReactNode }) {
  const files = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const queue = useRef<File[]>([]);
  const [progress, setProgress] = useState<Upload["progress"]>(null);
  const [drag, setDrag] = useState<Upload["drag"]>(null);

  const send = useCallback(async (picked: File[]) => {
    if (!picked.length) return;
    const running = queue.current.length > 0;
    queue.current.push(...picked);
    setProgress((p) => ({ done: p?.done ?? 0, total: (p?.total ?? 0) + picked.length, name: p?.name ?? picked[0].name }));
    if (running) return; // the loop below takes them

    let added = 0;
    const duplicates: string[] = [];
    const refused: string[] = [];
    while (queue.current.length) {
      const file = queue.current[0];
      setProgress((p) => p && { ...p, name: file.name });
      const form = new FormData();
      form.append("file", file);
      try {
        // The server says the same; checking here first means a 100 MB video is never sent.
        if (file.size > MAX_UPLOAD_BYTES) throw new ApiError(`${file.name} is over the 5 MB limit. Make it smaller and upload it again.`, 400);
        const { receipt } = await api<UploadResponse>("/api/receipts", { method: "POST", body: form });
        if (receipt.stage === "duplicate") duplicates.push(file.name); else added++;
      } catch (e) {
        refused.push(e instanceof ApiError ? e.message : `${file.name} could not be uploaded. Try again.`);
      }
      queue.current.shift(); // only now, so a file picked during the request sees a running queue
      setProgress((p) => p && { ...p, done: p.done + 1 });
    }
    setProgress(null);
    if (added || duplicates.length) notifyChanged();
    const done = [
      added && `${added} receipt${added === 1 ? "" : "s"} uploaded. ${added === 1 ? "It is" : "They are"} being read now.`,
      duplicates.length && `${duplicates.join(", ")} ${duplicates.length === 1 ? "was" : "were"} already here, so ${duplicates.length === 1 ? "it shows" : "they show"} as a duplicate. Delete ${duplicates.length === 1 ? "it" : "them"} from the queue.`,
    ].filter(Boolean).join(" ");
    if (done) toast.success(done);
    for (const message of refused) toast.error(message);
  }, []);

  // Dropping files anywhere on the page uploads them; without preventDefault the browser would open the file instead.
  // dragenter and dragleave fire for every element crossed, so a depth count tells when the drag leaves the page.
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files") ?? false;
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      if (depth++ === 0) setDrag({ count: e.dataTransfer?.items.length ?? 0 });
    };
    const leave = (e: DragEvent) => { if (hasFiles(e) && --depth <= 0) { depth = 0; setDrag(null); } };
    const over = (e: DragEvent) => { if (hasFiles(e)) e.preventDefault(); };
    const drop = (e: DragEvent) => {
      depth = 0;
      setDrag(null);
      if (!hasFiles(e)) return;
      e.preventDefault();
      void send([...(e.dataTransfer?.files ?? [])]);
    };
    const events: [string, (e: DragEvent) => void][] = [["dragenter", enter], ["dragleave", leave], ["dragover", over], ["drop", drop]];
    for (const [name, fn] of events) window.addEventListener(name, fn as EventListener);
    return () => { for (const [name, fn] of events) window.removeEventListener(name, fn as EventListener); };
  }, [send]);

  const pick = useCallback((useCamera = false) => (useCamera ? camera : files).current?.click(), []);
  const onPicked = (e: React.ChangeEvent<HTMLInputElement>) => { void send([...(e.target.files ?? [])]); e.target.value = ""; };

  return (
    <UploadContext.Provider value={{ progress, drag, pick }}>
      {children}
      <input ref={files} type="file" multiple accept="application/pdf,image/*,.heic,.heif" className="hidden" onChange={onPicked} />
      <input ref={camera} type="file" accept="image/*" capture="environment" className="hidden" onChange={onPicked} />
    </UploadContext.Provider>
  );
}

/** The small Upload button in the header, for the pages without a drop zone. */
export function UploadButton() {
  const { progress, pick } = useUpload();
  const label = progress ? `Uploading ${progress.done + 1} of ${progress.total}` : "Upload receipts";
  return (
    <Button variant="outline" size="sm" onClick={() => pick()} title="Upload receipts. You can also drop files on the page." aria-label={label}>
      {progress ? <Loader2Icon className="animate-spin" aria-hidden /> : <UploadIcon aria-hidden />}
      <span className="hidden sm:inline" aria-hidden>{progress ? "Uploading" : "Upload"}</span>
    </Button>
  );
}

// Soft, borderless-looking boxes: the ways in matter less than the receipts below them.
const BOX = "flex h-full w-full min-w-0 flex-col gap-2 rounded-xl p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/** A box's icon, title and one line under it. */
function BoxHead({ icon: Icon, title, sub, tone, iconKey }: { icon: LucideIcon; title: string; sub: ReactNode; tone?: string; iconKey?: string }) {
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <span key={iconKey} className={cn("grid size-9 shrink-0 place-items-center rounded-lg bg-background/80 text-muted-foreground", iconKey && "animate-in zoom-in-50 duration-200", tone)} aria-hidden><Icon className="size-4" /></span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{title}</span>
        <span className="block truncate text-xs text-muted-foreground">{sub}</span>
      </span>
    </span>
  );
}

/**
 * The two ways in, above "Reading now": a small email icon for the address to forward receipt emails to, and
 * upload, which takes the width as it is the one you act on here. The upload box takes a drop anywhere on the page and shows how an upload is going.
 */
export function Intake() {
  return (
    // The 60px email icon, a 12px gap, then upload: the feed's wells line up under these centres (dashboard.tsx).
    <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-3">
      <EmailBox />
      <UploadBox />
    </div>
  );
}

function UploadBox() {
  const { progress, drag, pick } = useUpload();
  const soft = "border border-dashed border-foreground/15 bg-card/60";
  if (progress) {
    return (
      <div role="status" className={cn(BOX, soft, "border-solid")}>
        <BoxHead icon={Loader2Icon} tone="[&_svg]:animate-spin" title={`Uploading ${Math.min(progress.done + 1, progress.total)} of ${progress.total}`} sub={progress.name} />
        <div className="mt-auto h-1 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Upload progress" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}>
          <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${(progress.done / progress.total) * 100}%` }} />
        </div>
      </div>
    );
  }
  return (
    <div className="min-w-0">
      <button
        type="button"
        onClick={() => pick()}
        className={cn(BOX, soft, "hover:border-foreground/30 hover:bg-card pointer-coarse:hidden", drag && "border-solid border-primary bg-primary/5 hover:border-primary hover:bg-primary/5")}
      >
        <BoxHead
          icon={UploadIcon}
          tone={drag ? "bg-primary/10 text-primary" : undefined}
          title={drag ? (drag.count > 1 ? `Drop to upload ${drag.count} files` : "Drop to upload") : "Upload receipts"}
          sub="Drop files here, or click to choose"
        />
      </button>
      {/* A touch screen has nothing to drag, so it gets the camera instead. */}
      <div className={cn(BOX, soft, "hidden pointer-coarse:flex")}>
        <BoxHead icon={UploadIcon} title="Upload receipts" sub="A photo or a file" />
        <div className="mt-auto flex gap-1.5">
          <Button size="xs" className="flex-1" onClick={() => pick(true)}><CameraIcon aria-hidden />Photo</Button>
          <Button size="xs" variant="outline" className="flex-1" onClick={() => pick()}><FileUpIcon aria-hidden />Files</Button>
        </div>
      </div>
    </div>
  );
}

/** The forwarding address as an icon: pointing at it shows the address, a click copies it. */
function EmailBox() {
  const { data } = useApi<SettingsResponse>("/api/settings", { live: false });
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const address = data?.forwardAddress;
  const box = "group relative grid h-full w-15 place-items-center rounded-xl bg-foreground/[0.035] text-muted-foreground transition-colors hover:bg-foreground/[0.07] hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
  if (data && !address) {
    return (
      <Link to="/settings" className={box} aria-label="Forwarding address not set. Open Settings.">
        <MailIcon className="size-4" aria-hidden />
        <Tip>
          <span className="block font-medium">No forwarding address yet</span>
          <span className="mt-0.5 block text-muted-foreground">Set one up in Settings.</span>
        </Tip>
      </Link>
    );
  }
  const copy = async () => {
    if (!address) return;
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      clearTimeout(timer.current); // a second click restarts the "Copied" time
      timer.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("Could not copy. Copy the address from the Settings page.");
    }
  };
  return (
    <button type="button" onClick={copy} disabled={!address} aria-label={!address ? "Forwarding address" : copied ? "Copied the forwarding address" : `Copy the forwarding address, ${address}`} className={cn(box, copied && "text-emerald-700 dark:text-emerald-400")}>
      <span className="sr-only" role="status">{copied ? "Copied" : ""}</span>
      {copied ? <CheckIcon key="copied" className="size-4 animate-in zoom-in-50 duration-200" aria-hidden /> : <MailIcon key="mail" className="size-4" aria-hidden />}
      {address && (
        <Tip show={copied}>
          {copied ? (
            <span className="flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-400"><CheckIcon className="size-3.5" aria-hidden />Copied to clipboard</span>
          ) : (
            <>
              <span className="block text-muted-foreground">Forward receipt emails to</span>
              <span className="mt-0.5 block font-mono text-[0.8rem] font-medium break-all">{address}</span>
              <span className="mt-2 flex items-center gap-1.5 border-t pt-1.5 text-muted-foreground"><CopyIcon className="size-3" aria-hidden />Click to copy</span>
            </>
          )}
        </Tip>
      )}
    </button>
  );
}

/**
 * A small card above its parent (a `group`), with a caret pointing at the parent's middle (a 60px icon), shown on
 * hover and keyboard focus, or while `show` is set. It grows out of the caret. It is part of the parent, so a click
 * on it is a click on the parent. A clear triangle joins it to the icon, so the pointer can cross to it diagonally.
 */
function Tip({ show = false, children }: { show?: boolean; children: ReactNode }) {
  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute left-0 bottom-full z-20 mb-2.5 w-max max-w-72 origin-[30px_100%] rounded-lg bg-popover px-3 py-2 text-left text-xs font-normal text-popover-foreground shadow-lg ring-1 ring-foreground/10 transition-[opacity,scale,translate] duration-150 ease-out group-hover:pointer-events-auto",
        show ? "translate-y-0 scale-100 opacity-100" : "translate-y-1 scale-95 opacity-0 group-hover:translate-y-0 group-hover:scale-100 group-hover:opacity-100 group-focus-visible:translate-y-0 group-focus-visible:scale-100 group-focus-visible:opacity-100",
      )}
    >
      {children}
      {/* From the card's bottom edge to the middle of the icon's right side: it covers little of the upload box, so that stays easy to click. */}
      <span className="absolute inset-x-0 top-full h-12 [clip-path:polygon(0_0,100%_0,60px_100%,0_100%)]" />
      <span className="absolute left-[25px] -bottom-[5px] size-2.5 rotate-45 border-r border-b border-foreground/10 bg-popover" />
    </span>
  );
}
