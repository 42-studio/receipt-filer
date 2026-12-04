import type { Action, MergeResponse, ReceiptRow } from "@api";
import { EllipsisIcon, EyeIcon, LinkIcon, Loader2Icon, MergeIcon, RotateCwIcon, Trash2Icon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ErrorAlert, StateBadge, ToneBadge } from "@/components/receipt-bits";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { api, notifyChanged, useApi, type ApiError } from "@/lib/api";
import { useReceiptNav } from "@/lib/nav";

const ICON: Record<Action, ReactNode> = { match: <LinkIcon aria-hidden />, retry: <RotateCwIcon aria-hidden />, merge: <MergeIcon aria-hidden />, delete: <Trash2Icon aria-hidden /> };

/**
 * Retry and delete with their busy state and the delete confirmation; match opens the match dialog.
 * Merge asks to confirm the one receipt on the same bank line (`sameLine`), or opens the merge picker when there is none or several.
 */
function useReceiptActions(r: ReceiptRow, onDeleted?: () => void) {
  const nav = useReceiptNav();
  const [busy, setBusy] = useState<Action | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [merging, setMerging] = useState(false);
  const [mergeTarget, setMergeTarget] = useState<ReceiptRow["sameLine"][number] | null>(null);

  const retry = async () => {
    setBusy("retry");
    try {
      const { receipt } = await api<{ receipt: ReceiptRow }>(`/api/receipts/${r.id}/retry`, { method: "POST" });
      toast.success(`${r.title} read again: ${receipt.stateLabel.toLowerCase()}`);
      notifyChanged();
    } catch (e) {
      toast.error((e as ApiError).message);
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    setBusy("delete");
    try {
      await api(`/api/receipts/${r.id}`, { method: "DELETE" });
      toast.success(`Deleted ${r.title}`);
      setConfirming(false);
      onDeleted?.();
      notifyChanged();
    } catch (e) {
      toast.error((e as ApiError).message);
    } finally {
      setBusy(null);
    }
  };
  const mergeOne = async () => {
    setBusy("merge");
    const ok = await postMerge(r, mergeTarget!.id);
    setBusy(null);
    if (ok) {
      setMergeTarget(null);
      onDeleted?.();
    }
  };
  const merge = () => (r.sameLine.length === 1 ? setMergeTarget(r.sameLine[0]) : setMerging(true));
  const run = (a: Action) => (a === "match" ? nav.open(r.id, true) : a === "retry" ? void retry() : a === "merge" ? merge() : setConfirming(true));

  const confirm = (
    <AlertDialog open={confirming} onOpenChange={setConfirming}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {r.title}?</AlertDialogTitle>
          <AlertDialogDescription>
            This removes the receipt, its stored files and its history here. Nothing changes in FreeAgent. You cannot undo this.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy === "delete"}>Cancel</AlertDialogCancel>
          {/* preventDefault keeps the dialog open until the delete has finished */}
          <AlertDialogAction variant="destructive" onClick={(e) => { e.preventDefault(); void remove(); }} disabled={busy === "delete"}>
            {busy === "delete" && <Loader2Icon className="animate-spin" aria-hidden />}Delete receipt
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
  const confirmMerge = (
    <AlertDialog open={mergeTarget !== null} onOpenChange={(open) => { if (!open && busy !== "merge") setMergeTarget(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Merge these receipts?</AlertDialogTitle>
          <AlertDialogDescription>
            The files of <Name>{r.title}</Name> move to <Name>{mergeTarget?.title}</Name> and go on its bank line. Then <Name>{r.title}</Name> is deleted.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy === "merge"}>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={(e) => { e.preventDefault(); void mergeOne(); }} disabled={busy === "merge"}>
            {busy === "merge" && <Loader2Icon className="animate-spin" aria-hidden />}Merge receipts
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
  const picker = merging && <MergeDialog r={r} onClose={() => setMerging(false)} onMerged={onDeleted} />;
  return { busy, run, confirm: <>{confirm}{confirmMerge}{picker}</>, nav };
}

/**
 * The receipt's one guided action as a button, and everything else it allows in a "⋯" menu.
 * `inDetails` drops "View details" (you are already there) and closes the dialog after a delete.
 */
export function ReceiptActions({ r, inDetails = false, size = "sm" }: { r: ReceiptRow; inDetails?: boolean; size?: "sm" | "default" }) {
  const nav = useReceiptNav();
  const { busy, run, confirm } = useReceiptActions(r, inDetails ? nav.closeAll : undefined);
  // which action is the guided one, and what it is called, come from the API (src/ui/app.ts)
  const primary = r.primary && r.actions.includes(r.primary.action) ? r.primary : null;
  // A same-purchase question has two answers, both on show: merge (the primary) or choose a bank line.
  const second = r.sameLine.length && primary?.action === "merge" && r.actions.includes("match") ? "match" : null;
  const others = r.actions.filter((a) => a !== primary?.action && a !== second);

  // On a card the question's two answers are the only choices, as equal halves; details and delete stay one click away (the title).
  if (second && !inDetails) {
    return (
      <div className="grid grid-cols-2 gap-2">
        <Button size={size} className="w-full" onClick={() => run("merge")} disabled={busy !== null}>
          {busy === "merge" && <Loader2Icon className="animate-spin" aria-hidden />}{primary!.label}
        </Button>
        <Button size={size} variant="outline" className="w-full" onClick={() => run("match")} disabled={busy !== null}>{r.matchLabel}</Button>
        {confirm}
      </div>
    );
  }

  return (
    <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1">
      {primary && (
        <Button
          size={size}
          variant={primary.action === "delete" ? "outline" : "default"}
          className={primary.action === "delete" ? "text-destructive hover:text-destructive" : undefined}
          onClick={() => run(primary.action)}
          disabled={busy !== null}
        >
          {busy === primary.action ? <Loader2Icon className="animate-spin" aria-hidden /> : ICON[primary.action]}
          {primary.label}
        </Button>
      )}
      {second && (
        <Button size={size} variant="outline" onClick={() => run("match")} disabled={busy !== null}>
          {ICON.match}{r.matchLabel}
        </Button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size={size === "sm" ? "icon-sm" : "icon"} variant="ghost" aria-label={`More actions for ${r.title}`} disabled={busy !== null}>
            {busy && busy !== primary?.action ? <Loader2Icon className="animate-spin" aria-hidden /> : <EllipsisIcon aria-hidden />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          {!inDetails && <DropdownMenuItem onSelect={() => nav.open(r.id)}><EyeIcon aria-hidden />View details</DropdownMenuItem>}
          {others.includes("match") && <DropdownMenuItem onSelect={() => run("match")}><LinkIcon aria-hidden />{r.matchLabel}</DropdownMenuItem>}
          {others.includes("retry") && <DropdownMenuItem onSelect={() => run("retry")}><RotateCwIcon aria-hidden />Read again</DropdownMenuItem>}
          {others.includes("merge") && <DropdownMenuItem onSelect={() => run("merge")}><MergeIcon aria-hidden />Merge into…</DropdownMenuItem>}
          {others.includes("delete") && (
            <>
              {(!inDetails || others.length > 1) && <DropdownMenuSeparator />}
              <DropdownMenuItem variant="destructive" onSelect={() => run("delete")}><Trash2Icon aria-hidden />Delete…</DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {confirm}
    </div>
  );
}

/** Pick the receipt to merge `r` into: its files move there and `r` is deleted. Same-amount receipts come first (from the API). */
function MergeDialog({ r, onClose, onMerged }: { r: ReceiptRow; onClose: () => void; onMerged?: () => void }) {
  const { data, error } = useApi<MergeResponse>(`/api/receipts/${r.id}/merge`, { live: false });
  const [busy, setBusy] = useState<string | null>(null);
  const merge = async (into: MergeResponse["targets"][number]) => {
    setBusy(into.id);
    if (await postMerge(r, into.id)) {
      onClose();
      onMerged?.();
    } else setBusy(null);
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && busy === null) onClose(); }}>
      <DialogContent className="flex max-h-[85svh] flex-col gap-0 p-0 sm:max-w-xl">
        <DialogHeader className="border-b p-4 pr-12 text-left">
          <DialogTitle>Merge {r.title} into another receipt</DialogTitle>
          <DialogDescription>
            Use this when two receipts are the same purchase, such as an order confirmation and its invoice.
            The files of {r.title} move to the receipt you choose, and both are attached to its bank line. Then {r.title} is deleted.
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {error ? <div className="p-4"><ErrorAlert error={error} /></div> : !data ? (
            <div className="space-y-3 p-4">{Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-12 w-full" />)}</div>
          ) : data.targets.length === 0 ? (
            <p className="px-4 py-12 text-center text-muted-foreground">No other receipt can take these files now.</p>
          ) : (
            <ul className="divide-y">
              {data.targets.map((t) => (
                <li key={t.id} className="flex items-center gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="flex flex-wrap items-center gap-2 font-medium break-words">
                      {t.sameAmount && <ToneBadge tone="ok">Same amount</ToneBadge>}
                      {t.title}
                    </p>
                    <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground tabular-nums">
                      Received {t.received} <StateBadge r={t} />
                    </p>
                  </div>
                  <span className="shrink-0 font-semibold tabular-nums">{t.amount}</span>
                  <Button size="sm" variant={t.sameAmount ? "default" : "outline"} onClick={() => merge(t)} disabled={busy !== null} aria-label={`Merge into ${t.title}, ${t.amount}`}>
                    {busy === t.id && <Loader2Icon className="animate-spin" aria-hidden />}Merge
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <DialogFooter className="m-0 border-t p-4">
          <Button variant="outline" onClick={onClose} disabled={busy !== null}>Cancel</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A receipt's name inside a sentence: in the text colour and bold, so it stands out from the words around it. */
const Name = ({ children }: { children: ReactNode }) => <span className="font-semibold break-words text-foreground">{children}</span>;

/** Merges `r` into the receipt `into`; shows the outcome as a toast and returns whether it worked. */
async function postMerge(r: ReceiptRow, into: string): Promise<boolean> {
  try {
    const { receipt } = await api<{ receipt: ReceiptRow }>(`/api/receipts/${r.id}/merge`, { method: "POST", json: { into } });
    toast.success(`Merged ${r.title} into ${receipt.title}: ${receipt.stateLabel.toLowerCase()}`);
    notifyChanged();
    return true;
  } catch (e) {
    toast.error((e as ApiError).message);
    return false;
  }
}

/**
 * The question a receipt on the same bank line as another asks, on a panel one tone step from the card.
 * `children` are its answers (ReceiptActions); without them (the details dialog) the answers are in the header.
 */
export function SameLineQuestion({ r, children }: { r: ReceiptRow; children?: ReactNode }) {
  const nav = useReceiptNav();
  if (!r.sameLine.length) return null;
  return (
    <section aria-label="Same purchase?" className="space-y-3 rounded-lg bg-muted/60 p-4">
      <div className="space-y-1">
        <h4 className="text-base font-semibold">Same purchase?</h4>
        <p className="text-sm text-muted-foreground">
          {r.sameLine.map((o, i) => <span key={o.id}>{i > 0 && " or "}<Link {...nav.link(o.id)} className="underline underline-offset-4 hover:text-foreground/80"><Name>{o.title}</Name></Link></span>)} {r.sameLine.length > 1 ? "fit" : "fits"} the same bank line.
        </p>
      </div>
      {children}
    </section>
  );
}
