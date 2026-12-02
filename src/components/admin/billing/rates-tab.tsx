"use client";

import { useMemo, useState } from "react";
import { Calculator, Plus, Trash2 } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, Dialog, ErrorState, Field, Input, Select, Skeleton, Table, Td, Textarea, Th } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { useDay } from "./shared";

type Provider = "anthropic" | "openai" | "google" | "voyage";
const PROVIDERS: Provider[] = ["anthropic", "openai", "google", "voyage"];
interface Item { modelPattern: string; inputPerMtok: number; outputPerMtok: number; cacheReadPerMtok: number; cacheWritePerMtok: number; cacheWrite1hPerMtok: number; perSearch: number }
interface Card_ {
  id: string; provider: Provider; version: number; status: "draft" | "published" | "retired"; effectiveFrom: string | null; notes: string;
  createdBy: string; createdAt: string; publishedBy: string | null; publishedAt: string | null; items: Item[];
}
interface RatesData {
  cards: Card_[]; inForce: Record<Provider, string | null>;
  fx: { version: number; sarPerUsd: number; reason: string | null; createdAt: string };
  fxHistory: Array<{ version: number; sarPerUsd: number; reason: string | null; createdBy: string; createdAt: string }>;
  unpriced: Array<{ provider: string; model: string; calls: number; lastUsedAt: string }>;
}
const PRICE_FIELDS: Array<keyof Omit<Item, "modelPattern">> = ["inputPerMtok", "outputPerMtok", "cacheReadPerMtok", "cacheWritePerMtok", "cacheWrite1hPerMtok", "perSearch"];

/** Admin panel → Billing → Rates: provider price lists (versioned, published = immutable), USD→SAR rate, calculator. */
export function RatesTab() {
  const { t } = useT();
  const day = useDay();
  const { data, error, reload } = useApi<RatesData>("/api/admin/billing/rates");
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return <Skeleton className="h-96" />;

  const newDraft = async (provider: Provider, copyFrom: string | null) => {
    setBusy(provider); setErr(null);
    try { const c = await api<Card_>("/api/admin/billing/rates", { body: { provider, copyFrom } }); await reload(); setEditing(c.id); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  };

  return (
    <div className="space-y-6" data-testid="billing-rates">
      {data.unpriced.length > 0 && (
        <Alert tone="warning" title={t("adm.bill.rates.unpricedTitle")}>
          <p className="mb-1">{t("adm.bill.rates.unpricedDesc")}</p>
          <ul className="list-disc ps-5">{data.unpriced.map((u) => <li key={`${u.provider}/${u.model}`}><bdi>{u.provider} · {u.model}</bdi> — {t("adm.bill.rates.unpricedCalls", { n: u.calls })}</li>)}</ul>
        </Alert>
      )}
      {err && <Alert tone="danger">{err}</Alert>}

      <div className="grid gap-6 xl:grid-cols-[1.6fr_1fr]">
        <Card>
          <CardHeader title={t("adm.bill.rates.title")} description={t("adm.bill.rates.desc")} />
          <div className="divide-y divide-border border-t border-border">
            {PROVIDERS.map((p) => {
              const cards = data.cards.filter((c) => c.provider === p);
              const live = cards.find((c) => c.id === data.inForce[p]);
              const draft = cards.find((c) => c.status === "draft");
              const others = cards.filter((c) => c.status !== "draft" && c.id !== live?.id);
              return (
                <div key={p} className="px-5 py-4" data-testid={`rates-${p}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-[14px] font-semibold text-fg">{t(`adm.bill.rates.provider.${p}`)}</p>
                      <p className="text-[12.5px] text-fg-3">
                        {live ? t("adm.bill.rates.inForce", { v: live.version, date: day(live.effectiveFrom!), n: live.items.length }) : t("adm.bill.rates.noneInForce")}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {live && <Button size="sm" variant="ghost" onClick={() => setEditing(live.id)}>{t("adm.bill.rates.view")}</Button>}
                      {draft
                        ? <Button size="sm" onClick={() => setEditing(draft.id)}>{t("adm.bill.rates.editDraft", { v: draft.version })}</Button>
                        : <Button size="sm" variant="secondary" loading={busy === p} icon={<Plus className="size-4" />} onClick={() => newDraft(p, live?.id ?? null)}>{t("adm.bill.rates.newDraft")}</Button>}
                    </div>
                  </div>
                  {draft && <p className="mt-2 text-[12.5px] text-warning">{t("adm.bill.rates.draftPending", { v: draft.version, n: draft.items.length })}</p>}
                  {others.length > 0 && (
                    <p className="mt-1.5 text-[12px] text-fg-3">{t("adm.bill.rates.history")}: {others.map((c) => (
                      <button key={c.id} className="me-2 underline-offset-2 hover:underline" onClick={() => setEditing(c.id)}>v{c.version} ({t(`adm.bill.rates.status.${c.status}`)}{c.effectiveFrom ? ` · ${day(c.effectiveFrom)}` : ""})</button>
                    ))}</p>
                  )}
                </div>
              );
            })}
          </div>
        </Card>
        <FxCard data={data} onChanged={reload} />
      </div>

      <CalculatorCard data={data} />
      {editing && <CardDialog id={editing} onClose={() => setEditing(null)} onChanged={reload} />}
    </div>
  );
}

function FxCard({ data, onChanged }: { data: RatesData; onChanged: () => void }) {
  const { t } = useT();
  const day = useDay();
  const [rate, setRate] = useState(String(data.fx.sarPerUsd));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setMsg(null);
    try { await api("/api/admin/billing/fx", { method: "PUT", body: { sarPerUsd: Number(rate), reason } }); setReason(""); setMsg({ tone: "success", text: t("adm.bill.fx.saved") }); onChanged(); }
    catch (x) { setMsg({ tone: "danger", text: (x as Error).message }); } finally { setBusy(false); }
  };
  return (
    <Card data-testid="fx-card">
      <CardHeader title={t("adm.bill.fx.title")} description={t("adm.bill.fx.desc", { v: data.fx.version })} />
      <form onSubmit={save} className="space-y-3 px-5 pb-4">
        <p className="text-2xl font-semibold tabular-nums text-fg">1 USD = {data.fx.sarPerUsd} SAR</p>
        <div className="grid grid-cols-[0.8fr_1.6fr] gap-2">
          <Field label={t("adm.bill.fx.rate")}><Input type="number" step="0.0001" min={0} value={rate} onChange={(e) => setRate(e.target.value)} required /></Field>
          <Field label={t("adm.bill.reason")}><Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} /></Field>
        </div>
        <Button type="submit" size="sm" loading={busy} disabled={reason.trim().length < 3 || Number(rate) === data.fx.sarPerUsd}>{t("adm.bill.fx.save")}</Button>
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      </form>
      <ul className="space-y-1 border-t border-border px-5 py-3 text-[12px] text-fg-3">
        {data.fxHistory.map((h) => <li key={h.version}>v{h.version} · {h.sarPerUsd} · {day(h.createdAt)} · {h.reason ?? ""}</li>)}
      </ul>
    </Card>
  );
}

function CardDialog({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const { t } = useT();
  const day = useDay();
  const { data, error, reload } = useApi<Card_>(`/api/admin/billing/rates/${id}`);
  const [items, setItems] = useState<Item[] | null>(null);
  const [notes, setNotes] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ tone: "success" | "danger" | "warning"; text: string } | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [reason, setReason] = useState("");
  const [effective, setEffective] = useState("");
  const [allowZero, setAllowZero] = useState(false);
  const [zeroModels, setZeroModels] = useState<string[]>([]);

  const rows = items ?? data?.items ?? [];
  const editable = data?.status === "draft";
  const dirty = data && (JSON.stringify(rows) !== JSON.stringify(data.items) || (notes !== null && notes !== data.notes));
  const setCell = (i: number, k: keyof Item, v: string) => setItems(rows.map((r, j) => (j === i ? { ...r, [k]: k === "modelPattern" ? v : Number(v) } : r)));
  const fillCache = (i: number) => setItems(rows.map((r, j) => (j === i ? { ...r, cacheReadPerMtok: round(r.inputPerMtok * 0.1), cacheWritePerMtok: round(r.inputPerMtok * 1.25), cacheWrite1hPerMtok: round(r.inputPerMtok * 2) } : r)));

  const save = async () => {
    setBusy("save"); setMsg(null);
    try { await api(`/api/admin/billing/rates/${id}`, { method: "PUT", body: { items: rows, notes: notes ?? data?.notes ?? "" } }); setItems(null); setNotes(null); await reload(); onChanged(); setMsg({ tone: "success", text: t("adm.bill.rates.saved") }); }
    catch (e) { setMsg({ tone: "danger", text: (e as Error).message }); } finally { setBusy(null); }
  };
  const remove = async () => {
    setBusy("delete");
    try { await api(`/api/admin/billing/rates/${id}`, { method: "DELETE" }); onChanged(); onClose(); }
    catch (e) { setMsg({ tone: "danger", text: (e as Error).message }); setBusy(null); }
  };
  const publish = async () => {
    setBusy("publish"); setMsg(null);
    try {
      await api(`/api/admin/billing/rates/${id}/publish`, { body: { reason, effectiveFrom: effective ? new Date(effective).toISOString() : null, ...(allowZero ? { allowZeroPrices: true } : {}) } });
      onChanged(); onClose();
    } catch (e) {
      const d = (e as { details?: { code?: string; models?: string[] } }).details;
      if (d?.code === "zero_prices") setZeroModels(d.models ?? []);
      setMsg({ tone: "danger", text: (e as Error).message });
    } finally { setBusy(null); }
  };

  return (
    <Dialog open onClose={onClose} size="xl"
      title={data ? t("adm.bill.rates.cardTitle", { provider: t(`adm.bill.rates.provider.${data.provider}`), v: data.version }) : "…"}
      description={data ? (data.status === "draft" ? t("adm.bill.rates.draftDesc") : t("adm.bill.rates.publishedDesc", { status: t(`adm.bill.rates.status.${data.status}`), date: day(data.effectiveFrom), by: data.publishedBy ?? "" })) : undefined}
      footer={editable ? <>
        <Button variant="ghost" loading={busy === "delete"} onClick={remove} icon={<Trash2 className="size-4" />}>{t("adm.bill.rates.deleteDraft")}</Button>
        <Button variant="secondary" loading={busy === "save"} disabled={!dirty} onClick={save}>{t("adm.bill.save")}</Button>
        <Button disabled={Boolean(dirty)} onClick={() => setPublishing(true)} data-testid="publish-card">{t("adm.bill.rates.publish")}</Button>
      </> : <Button variant="secondary" onClick={onClose}>{t("adm.bill.rates.close")}</Button>}>
      {error ? <ErrorState error={error} onRetry={reload} /> : !data ? <Skeleton className="h-40" /> : (
        <div className="space-y-4">
          <p className="text-[12.5px] text-fg-3">{t("adm.bill.rates.units")}</p>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-[13px]">
              <thead><tr className="text-start text-[11.5px] uppercase tracking-wide text-fg-3">
                <th className="px-1 py-2 text-start">{t("adm.bill.rates.col.model")}</th>
                {PRICE_FIELDS.map((f) => <th key={f} className="px-1 py-2 text-start">{t(`adm.bill.rates.col.${f}`)}</th>)}
                {editable && <th />}
              </tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i} className="border-t border-border">
                    <td className="px-1 py-1.5">{editable ? <Input value={r.modelPattern} onChange={(e) => setCell(i, "modelPattern", e.target.value)} dir="ltr" className="font-mono text-[12.5px]" aria-label={t("adm.bill.rates.col.model")} /> : <span className="font-mono" dir="ltr">{r.modelPattern}</span>}</td>
                    {PRICE_FIELDS.map((f) => (
                      <td key={f} className="px-1 py-1.5">{editable
                        ? <Input type="number" step="0.0001" min={0} value={String(r[f])} onChange={(e) => setCell(i, f, e.target.value)} dir="ltr" className="w-24 tabular-nums" aria-label={`${r.modelPattern} ${t(`adm.bill.rates.col.${f}`)}`} />
                        : <span className="tabular-nums">{r[f]}</span>}</td>
                    ))}
                    {editable && <td className="whitespace-nowrap px-1 py-1.5">
                      <Button size="sm" variant="ghost" onClick={() => fillCache(i)} title={t("adm.bill.rates.fillCacheHint")}>{t("adm.bill.rates.fillCache")}</Button>
                      <Button size="sm" variant="ghost" onClick={() => setItems(rows.filter((_, j) => j !== i))} aria-label={t("adm.bill.rates.removeRow")}><Trash2 className="size-4" /></Button>
                    </td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {editable && <Button size="sm" variant="secondary" icon={<Plus className="size-4" />} onClick={() => setItems([...rows, { modelPattern: "", inputPerMtok: 0, outputPerMtok: 0, cacheReadPerMtok: 0, cacheWritePerMtok: 0, cacheWrite1hPerMtok: 0, perSearch: 0 }])}>{t("adm.bill.rates.addModel")}</Button>}
          <Field label={t("adm.bill.rates.notes")}>
            {editable ? <Textarea rows={2} value={notes ?? data.notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000} /> : <p className="text-[13px] text-fg-2">{data.notes || "—"}</p>}
          </Field>
          {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
          {publishing && editable && (
            <div className="space-y-3 rounded-xl border border-accent/40 bg-accent/5 p-4">
              <p className="text-[13.5px] font-medium text-fg">{t("adm.bill.rates.publishTitle")}</p>
              <p className="text-[12.5px] text-fg-2">{t("adm.bill.rates.publishDesc")}</p>
              <div className="grid gap-3 md:grid-cols-[1fr_1.6fr]">
                <Field label={t("adm.bill.rates.effective")} hint={t("adm.bill.rates.effectiveHint")}><Input type="datetime-local" value={effective} onChange={(e) => setEffective(e.target.value)} /></Field>
                <Field label={t("adm.bill.reason")} hint={t("adm.bill.rates.reasonHint")}><Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} /></Field>
              </div>
              {zeroModels.length > 0 && (
                <label className="flex items-center gap-2 text-[13px] text-warning"><input type="checkbox" checked={allowZero} onChange={(e) => setAllowZero(e.target.checked)} />{t("adm.bill.rates.allowZero", { models: zeroModels.join(", ") })}</label>
              )}
              <Button loading={busy === "publish"} disabled={reason.trim().length < 3} onClick={publish} data-testid="confirm-publish">{t("adm.bill.rates.publishConfirm")}</Button>
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;

interface QuoteResult {
  rate: { cardVersion: number; modelPattern: string } | null;
  lines: Array<{ unit: string; quantity: number; rateUsd: number; usd: number }>;
  costUsd: number; fx: { version: number; sarPerUsd: number }; costSar: number; priceSar: number; credits: number; exactCredits: number;
  settings: { version: number; targetMargin: number; creditValueSar: number; minExecutionCredits: number };
}

function CalculatorCard({ data }: { data: RatesData }) {
  const { t } = useT();
  const [provider, setProvider] = useState<Provider>("anthropic");
  const [cardId, setCardId] = useState<string>("");
  const [model, setModel] = useState("claude-opus-5-5");
  const [u, setU] = useState({ input: "10000", output: "2000", cacheRead: "0", cacheWrite: "0", cacheWrite1h: "0", searches: "0" });
  const [res, setRes] = useState<QuoteResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const cards = data.cards.filter((c) => c.provider === provider);
  const patterns = useMemo(() => [...new Set(cards.flatMap((c) => c.items.map((i) => i.modelPattern.replace(/\*$/, ""))))], [cards]);
  const usd = (n: number) => `$${n < 0.01 ? n.toFixed(6) : n.toFixed(4)}`;

  const run = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      setRes(await api<QuoteResult>("/api/admin/billing/quote", { body: { provider, model, cardId: cardId || null,
        usage: Object.fromEntries(Object.entries(u).map(([k, v]) => [k, Math.max(0, Math.round(Number(v) || 0))])) } }));
    } catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  };

  return (
    <Card data-testid="calculator">
      <CardHeader title={<span className="inline-flex items-center gap-2"><Calculator className="size-4 text-fg-3" aria-hidden />{t("adm.bill.calc.title")}</span>} description={t("adm.bill.calc.desc")} />
      <form onSubmit={run} className="grid gap-3 px-5 pb-4 md:grid-cols-4">
        <Field label={t("adm.bill.calc.provider")}>
          <Select value={provider} onChange={(e) => { setProvider(e.target.value as Provider); setCardId(""); }}>
            {PROVIDERS.map((p) => <option key={p} value={p}>{t(`adm.bill.rates.provider.${p}`)}</option>)}
          </Select>
        </Field>
        <Field label={t("adm.bill.calc.card")}>
          <Select value={cardId} onChange={(e) => setCardId(e.target.value)}>
            <option value="">{t("adm.bill.calc.inForce")}</option>
            {cards.map((c) => <option key={c.id} value={c.id}>v{c.version} · {t(`adm.bill.rates.status.${c.status}`)}</option>)}
          </Select>
        </Field>
        <Field label={t("adm.bill.calc.model")}>
          <Input value={model} onChange={(e) => setModel(e.target.value)} list="calc-models" dir="ltr" required />
          <datalist id="calc-models">{patterns.map((p) => <option key={p} value={p} />)}</datalist>
        </Field>
        <div />
        {(Object.keys(u) as Array<keyof typeof u>).map((k) => (
          <Field key={k} label={t(`adm.bill.calc.${k}`)}><Input type="number" min={0} step={1} value={u[k]} onChange={(e) => setU({ ...u, [k]: e.target.value })} dir="ltr" className="tabular-nums" /></Field>
        ))}
        <div className="flex items-end md:col-span-2"><Button type="submit" loading={busy}>{t("adm.bill.calc.run")}</Button></div>
      </form>
      {err && <div className="px-5 pb-4"><Alert tone="danger">{err}</Alert></div>}
      {res && (
        <div className="border-t border-border px-5 py-4" data-testid="quote-result">
          {!res.rate ? <Alert tone="warning">{t("adm.bill.calc.noRate")}</Alert> : (
            <div className="grid gap-5 lg:grid-cols-[1.3fr_1fr]">
              <Table>
                <thead><tr><Th>{t("adm.bill.calc.unit")}</Th><Th className="text-end">{t("adm.bill.calc.quantity")}</Th><Th className="text-end">{t("adm.bill.calc.rate")}</Th><Th className="text-end">USD</Th></tr></thead>
                <tbody>
                  {res.lines.map((l) => <tr key={l.unit}><Td>{t(`adm.bill.calc.line.${l.unit}`)}</Td><Td className="text-end tabular-nums">{l.quantity.toLocaleString("en")}</Td><Td className="text-end tabular-nums">{l.rateUsd}</Td><Td className="text-end tabular-nums">{usd(l.usd)}</Td></tr>)}
                </tbody>
              </Table>
              <dl className="grid grid-cols-2 gap-2 text-[13px]">
                <dt className="text-fg-3">{t("adm.bill.calc.costUsd")}</dt><dd className="text-end tabular-nums">{usd(res.costUsd)}</dd>
                <dt className="text-fg-3">{t("adm.bill.calc.costSar", { fx: res.fx.sarPerUsd })}</dt><dd className="text-end tabular-nums">SAR {res.costSar.toFixed(6)}</dd>
                <dt className="text-fg-3">{t("adm.bill.calc.price", { m: Math.round(res.settings.targetMargin * 100) })}</dt><dd className="text-end tabular-nums">SAR {res.priceSar.toFixed(6)}</dd>
                <dt className="text-fg-3">{t("adm.bill.calc.exact")}</dt><dd className="text-end tabular-nums">{res.exactCredits.toFixed(3)}</dd>
                <dt className="font-medium text-fg">{t("adm.bill.calc.credits")}</dt><dd className="text-end text-xl font-semibold tabular-nums text-fg" data-testid="quote-credits">{res.credits.toLocaleString("en")}</dd>
                <dd className="col-span-2 text-[12px] text-fg-3">{t("adm.bill.calc.basis", { card: res.rate.cardVersion, pattern: res.rate.modelPattern, fx: res.fx.version, s: res.settings.version, min: res.settings.minExecutionCredits })}</dd>
              </dl>
            </div>
          )}
          <div className="mt-3"><Badge tone="neutral">{t("adm.bill.calc.internal")}</Badge></div>
        </div>
      )}
    </Card>
  );
}
