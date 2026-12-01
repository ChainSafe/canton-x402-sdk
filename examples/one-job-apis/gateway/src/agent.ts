// A scripted delegate. The plan for each task is fixed so the demo runs the same
// way every time; the calls, the 402s and the payments behind it are real.
//
// SPDX-License-Identifier: Apache-2.0

import { findTool } from "@chainsafe/x402-example-one-job-catalog";

import { invokeMerchant, invokeMerchantPrepaid } from "./pay.ts";
import { consumePrepaidCall, prepaidCallsFor } from "./store.ts";

type Results = Record<string, unknown>;

interface PlanStep {
  tool: string;
  /** Why the agent picked this job, in one line. */
  why: string;
  input: (r: Results) => { text: string; other?: string };
}

interface Task {
  id: string;
  title: string;
  /** Financial flows sit in their own section of the demo. */
  section: "financial" | "general";
  /** What the person typed. */
  ask: string;
  steps: PlanStep[];
  answer: (r: Results, skipped: string[]) => string;
}

const CONTACTS = [
  "name,email,phone,company",
  "Ada Lovelace,ada@example.com,+44 20 7946 0958,Analytical Engines",
  "Grace Hopper,grace@example.org,+1 415 555 0100,Compilers Inc",
  "Alan Turing,alan@example.net,+44 161 496 0000,Bletchley Labs",
].join("\n");

const DEPLOY_TOKEN =
  "eyJhbGciOiJub25lIn0.eyJzdWIiOiJkZXBsb3ktYm90IiwiZXhwIjoxODAwMDAwMDAwLCJzY29wZSI6ImRlcGxveTpwcm9kIn0.";

const SUPPLIER = "Northwind Metals AG";
const SUPPLIER_IBAN = "CH93 0076 2011 6238 5295 7";
const INVOICE_AMOUNT = "12400";
const INVOICE_CURRENCY = "EUR";
const INVOICE_REFERENCE = "INV-2041";
const INVOICE = [
  "Supplier: Northwind Metals AG",
  "Account name: Northwind Metals AG",
  "VAT: CHE123456789",
  "IBAN: CH93 0076 2011 6238 5295 7",
  "Amount: 12400",
  "Currency: EUR",
  "Reference: INV-2041",
  "Due: 2026-12-15",
  "Country: CH",
].join("\n");

const COMPANY = "Helvetia Metals AG";
const TRANSFER_ID = "upd-2041";
const PARTY = "alice::1220";
const INSTRUMENT = "CantonCoin";
const EXPECTED_SETTLEMENT = "50000 CantonCoin REF-2041";

function get<T = unknown>(r: Results, tool: string, key: string): T | undefined {
  const v = r[tool];
  if (v && typeof v === "object" && key in v) return (v as Record<string, T>)[key];
  return undefined;
}

/** Keep every result when one task calls the same job twice. The last result stays on `tool`. */
function remember(r: Results, tool: string, value: unknown): void {
  const prior = r[tool];
  if (prior !== undefined) {
    const many = r[`@${tool}`];
    r[`@${tool}`] = Array.isArray(many) ? [...many, value] : [prior, value];
  }
  r[tool] = value;
}

function each<T = unknown>(r: Results, tool: string): T[] {
  const many = r[`@${tool}`];
  if (Array.isArray(many)) return many as T[];
  return r[tool] === undefined ? [] : [r[tool] as T];
}

export const TASKS: Task[] = [
  {
    id: "release-payment",
    section: "financial",
    title: "Release a supplier payment",
    ask: "Release the Northwind Metals invoice. It is 12,400 EUR to their Swiss account, reference INV-2041. Screen them, price it in USD from the operating account, and send it only if the payee matches.",
    steps: [
      { tool: "invoice.read", why: "Read who we pay, and how much", input: () => ({ text: INVOICE }) },
      {
        tool: "iban.parse",
        why: "Check the account number",
        input: (r) => ({ text: get<string>(r, "invoice.read", "iban") ?? SUPPLIER_IBAN }),
      },
      {
        tool: "payee.match",
        why: "Does the name on the invoice own that account?",
        input: (r) => ({
          text: get<string>(r, "invoice.read", "accountName") ?? SUPPLIER,
          other: get<string>(r, "invoice.read", "iban") ?? SUPPLIER_IBAN,
        }),
      },
      {
        tool: "sanctions.screen",
        why: "Screen the supplier before money moves",
        input: (r) => ({
          text: get<string>(r, "invoice.read", "supplier") ?? SUPPLIER,
          other: get<string>(r, "invoice.read", "country") ?? "CH",
        }),
      },
      {
        tool: "fx.quote",
        why: "Price the euro invoice in dollars",
        input: (r) => ({
          text: String(get<number>(r, "invoice.read", "amount") ?? INVOICE_AMOUNT),
          other: `${get<string>(r, "invoice.read", "currency") ?? INVOICE_CURRENCY} USD`,
        }),
      },
      { tool: "balance.read", why: "Is the operating account able to cover it?", input: () => ({ text: "usd-operating" }) },
      {
        tool: "payment.instruct",
        why: "Release the payment",
        input: (r) => ({
          text: get<string>(r, "invoice.read", "iban") ?? SUPPLIER_IBAN,
          other: `${get<number>(r, "invoice.read", "amount") ?? INVOICE_AMOUNT} ${get<string>(r, "invoice.read", "currency") ?? INVOICE_CURRENCY} ${get<string>(r, "invoice.read", "reference") ?? INVOICE_REFERENCE}`,
        }),
      },
    ],
    answer: (r, skipped) => {
      const supplier = get<string>(r, "invoice.read", "supplier") ?? SUPPLIER;
      const match = get<string>(r, "payee.match", "match");
      const screen = get<string>(r, "sanctions.screen", "status");
      const usd = get<number>(r, "fx.quote", "result");
      const available = get<number>(r, "balance.read", "available");
      const paymentId = get<string>(r, "payment.instruct", "paymentId");
      const parts = [
        match ? `${supplier} ${match === "match" ? "matches" : match === "close" ? "is a close match for" : "does not match"} the account holder.` : "",
        screen ? `Sanctions: ${screen}.` : "",
        usd !== undefined ? `12,400 EUR is ${usd.toLocaleString("en-US", { maximumFractionDigits: 2 })} USD.` : "",
        available !== undefined ? `The operating account has ${available.toLocaleString("en-US")} USD available.` : "",
        paymentId ? `Payment ${paymentId} is accepted for ${INVOICE_REFERENCE}.` : "",
      ];
      if (skipped.length) parts.push(`Not done: ${skipped.join(", ")}.`);
      return parts.filter(Boolean).join(" ") || "The payment was not released.";
    },
  },
  {
    id: "onboard-company",
    section: "financial",
    title: "Onboard a company",
    ask: "Onboard Helvetia Metals AG before we open an account. Look up the registry, check the VAT id, list the beneficial owners, and screen the company and the owners.",
    steps: [
      { tool: "company.lookup", why: "Confirm the company exists and is active", input: () => ({ text: COMPANY }) },
      {
        tool: "vat.check",
        why: "Check the VAT id on that record",
        input: (r) => ({ text: get<string>(r, "company.lookup", "vatId") ?? "CHE123456789" }),
      },
      { tool: "ubo.list", why: "List who owns it", input: () => ({ text: COMPANY }) },
      {
        tool: "sanctions.screen",
        why: "Screen the company",
        input: () => ({ text: COMPANY, other: "CH" }),
      },
      {
        tool: "sanctions.screen",
        why: "Screen the beneficial owners",
        input: (r) => {
          const owners = get<Array<{ name: string }>>(r, "ubo.list", "owners") ?? [];
          const names = owners.map((owner) => owner.name).filter((name) => name !== `${COMPANY} treasury`);
          return { text: names.join("; ") || COMPANY, other: "CH" };
        },
      },
    ],
    answer: (r, skipped) => {
      const name = get<string>(r, "company.lookup", "name") ?? COMPANY;
      const status = get<string>(r, "company.lookup", "status");
      const vat = get<string>(r, "vat.check", "id");
      const vatOk = get<boolean>(r, "vat.check", "valid");
      const owners = get<Array<{ name: string; percent: number }>>(r, "ubo.list", "owners") ?? [];
      const screens = each<{ status: string; hits: Array<{ name: string; list: string }> }>(r, "sanctions.screen");
      const ownerScreen = screens[1];
      const hit = ownerScreen?.hits?.[0];
      const parts = [
        status ? `${name} is ${status} on the demo registry.` : "",
        vat ? `VAT ${vat} ${vatOk ? "checks out" : "did not check out"}.` : "",
        owners.length ? `Owners: ${owners.map((owner) => `${owner.name} ${owner.percent}%`).join(", ")}.` : "",
        hit ? `${hit.name} is a hit on ${hit.list}. Do not open the account until that hit is reviewed.` : ownerScreen ? "The company and the owners are clear." : "",
      ];
      if (skipped.length) parts.push(`Not done: ${skipped.join(", ")}.`);
      return parts.filter(Boolean).join(" ") || "The company was not onboarded.";
    },
  },
  {
    id: "confirm-settlement",
    section: "financial",
    title: "Confirm a ledger settlement",
    ask: "We expected 50,000 Canton Coin on transfer upd-2041, reference REF-2041, into party alice::1220. Confirm it settled and read the holding.",
    steps: [
      { tool: "transfer.status", why: "Read whether the transfer settled", input: () => ({ text: TRANSFER_ID }) },
      {
        tool: "settlement.match",
        why: "Match it to the expected receipt",
        input: (r) => ({
          text: EXPECTED_SETTLEMENT,
          other: JSON.stringify(r["transfer.status"] ?? { transferId: TRANSFER_ID }),
        }),
      },
      {
        tool: "holding.read",
        why: "Read what that party holds now",
        input: (r) => ({
          text: get<string>(r, "transfer.status", "receiver") ?? PARTY,
          other: get<string>(r, "transfer.status", "instrument") ?? INSTRUMENT,
        }),
      },
    ],
    answer: (r, skipped) => {
      const status = get<string>(r, "transfer.status", "status");
      const amount = get<number>(r, "transfer.status", "amount");
      const outcome = get<string>(r, "settlement.match", "outcome");
      const quantity = get<number>(r, "holding.read", "quantity");
      const parts = [
        status ? `Transfer ${TRANSFER_ID} is ${status}${amount !== undefined ? ` for ${amount.toLocaleString("en-US")} Canton Coin` : ""}.` : "",
        outcome ? `The receipt is ${outcome} against REF-2041.` : "",
        quantity !== undefined ? `${PARTY} holds ${quantity.toLocaleString("en-US")} Canton Coin.` : "",
      ];
      if (skipped.length) parts.push(`Not done: ${skipped.join(", ")}.`);
      return parts.filter(Boolean).join(" ") || "The settlement was not confirmed.";
    },
  },
  {
    id: "domain-check",
    section: "general",
    title: "Vet a partner's domain",
    ask: "Before I email chainsafe.io, check the site is up, the certificate is fine and their mail is set up. Short answer.",
    steps: [
      { tool: "url.status", why: "Is the site answering?", input: () => ({ text: "https://chainsafe.io" }) },
      { tool: "cert.expiry", why: "When does the certificate run out?", input: () => ({ text: "chainsafe.io" }) },
      { tool: "dns.lookup", why: "Who handles their mail?", input: () => ({ text: "chainsafe.io", other: "MX" }) },
      { tool: "email.mx", why: "Would an address there receive mail?", input: () => ({ text: "info@chainsafe.io" }) },
      {
        tool: "text.summary",
        why: "Boil the findings down for you",
        input: (r) => ({ text: findings(r).join(" ") || "No checks came back.", other: "40" }),
      },
    ],
    answer: (r, skipped) => {
      const lines = findings(r);
      const summary = get<string>(r, "text.summary", "summary");
      const head = summary ?? (lines.length ? lines.join(" ") : "None of the checks came back.");
      return skipped.length ? `${head} Not checked: ${skipped.join(", ")}.` : head;
    },
  },
  {
    id: "contacts",
    section: "general",
    title: "Clean a contact export",
    ask: "Turn this contact export into JSON for the CRM, with emails and phone numbers masked, and give me a fingerprint of the clean file.",
    steps: [
      { tool: "text.pii", why: "Mask emails and phone numbers first", input: () => ({ text: CONTACTS }) },
      {
        tool: "csv.json",
        why: "Turn the masked CSV into rows",
        input: (r) => ({ text: get<string>(r, "text.pii", "text") ?? CONTACTS }),
      },
      {
        tool: "hash.sha256",
        why: "Fingerprint the clean file so you can prove what was imported",
        input: (r) => ({ text: JSON.stringify(get(r, "csv.json", "rows") ?? []) }),
      },
    ],
    answer: (r, skipped) => {
      const rows = get<unknown[]>(r, "csv.json", "rows");
      const hex = get<string>(r, "hash.sha256", "hex");
      const parts = [
        rows ? `${rows.length} contacts are ready for the CRM, with emails and phone numbers masked.` : "The export could not be converted.",
        hex ? `Fingerprint of the clean file: ${hex.slice(0, 16)}…` : "",
      ];
      if (skipped.length) parts.push(`Not done: ${skipped.join(", ")}.`);
      return parts.filter(Boolean).join(" ");
    },
  },
  {
    id: "deploy-token",
    section: "general",
    title: "Read a deploy token",
    ask: "What can this deploy token do, and when does the job that uses it run? It runs on 0 9 * * 1-5.",
    steps: [
      { tool: "jwt.read", why: "Decode what the token claims", input: () => ({ text: DEPLOY_TOKEN }) },
      { tool: "cron.english", why: "Put the schedule into words", input: () => ({ text: "0 9 * * 1-5" }) },
    ],
    answer: (r, skipped) => {
      const payload = get<Record<string, unknown>>(r, "jwt.read", "payload");
      const sentence = get<string>(r, "cron.english", "sentence");
      const parts: string[] = [];
      if (payload) {
        const exp = typeof payload.exp === "number" ? new Date(payload.exp * 1000).toISOString().slice(0, 10) : "no date";
        parts.push(`The token belongs to ${String(payload.sub ?? "an unnamed subject")}, may ${String(payload.scope ?? "do nothing stated")}, and expires on ${exp}. Its signature was not checked.`);
      }
      if (sentence) parts.push(`The job runs ${sentence.charAt(0).toLowerCase()}${sentence.slice(1)}`);
      if (skipped.length) parts.push(`Not done: ${skipped.join(", ")}.`);
      return parts.join(" ") || "Nothing came back.";
    },
  },
];

function findings(r: Results): string[] {
  const out: string[] = [];
  const status = get<number>(r, "url.status", "status");
  if (status !== undefined) out.push(`The site answers with HTTP ${status}.`);
  const until = get<string>(r, "cert.expiry", "validTo");
  if (until) {
    const ms = Date.parse(until);
    const days = Number.isNaN(ms) ? undefined : Math.floor((ms - Date.now()) / 86_400_000);
    out.push(days !== undefined ? `The certificate has ${days} days left.` : `The certificate is valid until ${until}.`);
  }
  const records = get<Array<{ exchange?: string }>>(r, "dns.lookup", "records");
  if (records?.length) out.push(`Mail goes to ${records.map((x) => x.exchange).filter(Boolean).slice(0, 2).join(" and ")}.`);
  const valid = get<boolean>(r, "email.mx", "validSyntax");
  const mx = get<unknown[]>(r, "email.mx", "mx");
  if (valid !== undefined) out.push(mx?.length ? "An address there can receive mail." : "No mail server answered for that address.");
  return out;
}

export function publicTasks() {
  return TASKS.map((t) => ({
    id: t.id,
    title: t.title,
    section: t.section,
    ask: t.ask,
    steps: t.steps.map((s) => ({ tool: s.tool, why: s.why, cents: findTool(s.tool)?.cents ?? 1 })),
  }));
}

export type AgentEvent =
  | { type: "plan"; task: string; budgetCents: number; steps: Array<{ tool: string; why: string; cents: number }> }
  | { type: "step"; index: number; state: "asking" | "paid" | "failed" | "skipped"; tool: string; cents: number; spent: number; note?: string; result?: unknown; transaction?: string }
  | { type: "done"; answer: string; spent: number; budgetCents: number; calls: number };

/**
 * Run a task inside a budget. `pay` is called once per settled job so the
 * caller can record the spend and ring the till.
 */
export async function runTask(
  taskId: string,
  budgetCents: number,
  emit: (e: AgentEvent) => void,
  onPaid: (tool: string, cents: number, transaction: string) => void,
  canAfford: (cents: number) => boolean,
  userId: string,
): Promise<void> {
  const task = TASKS.find((t) => t.id === taskId);
  if (!task) throw new Error("Unknown task.");

  const plan = task.steps.map((s) => ({ tool: s.tool, why: s.why, cents: findTool(s.tool)?.cents ?? 1 }));
  emit({ type: "plan", task: task.id, budgetCents, steps: plan });

  const results: Results = {};
  const skipped: string[] = [];
  let spent = 0;
  let calls = 0;

  for (const [index, step] of task.steps.entries()) {
    const cents = plan[index]!.cents;
    const useQuota = prepaidCallsFor(userId) > 0;
    if (!useQuota) {
      if (spent + cents > budgetCents) {
        skipped.push(step.tool);
        emit({ type: "step", index, state: "skipped", tool: step.tool, cents, spent, note: `${cents}¢ would go over the ${budgetCents}¢ budget` });
        continue;
      }
      if (!canAfford(cents)) {
        skipped.push(step.tool);
        emit({ type: "step", index, state: "skipped", tool: step.tool, cents, spent, note: "Your daily cap is used up" });
        continue;
      }
    }
    emit({ type: "step", index, state: "asking", tool: step.tool, cents: useQuota ? 0 : cents, spent });
    await pause(450);
    try {
      const input = step.input(results);
      const paid = useQuota
        ? await invokeMerchantPrepaid(step.tool, input)
        : await invokeMerchant(step.tool, input);
      if (useQuota && !consumePrepaidCall(userId)) {
        throw new Error("Prepaid quota ran out.");
      }
      remember(results, step.tool, paid.result);
      spent += useQuota ? 0 : cents;
      calls += 1;
      onPaid(step.tool, useQuota ? 0 : cents, paid.receipt.transaction);
      emit({
        type: "step",
        index,
        state: "paid",
        tool: step.tool,
        cents: useQuota ? 0 : cents,
        spent,
        result: paid.result,
        transaction: paid.receipt.transaction,
        note: useQuota ? "Spent prepaid quota (no per-call 402)." : undefined,
      });
    } catch (err) {
      skipped.push(step.tool);
      emit({ type: "step", index, state: "failed", tool: step.tool, cents, spent, note: shortError(err) });
    }
    await pause(250);
  }

  emit({ type: "done", answer: task.answer(results, skipped), spent, budgetCents, calls });
}

function shortError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  try {
    const parsed = JSON.parse(raw) as { error?: string };
    if (parsed.error) return parsed.error;
  } catch {
    /* not json */
  }
  return raw.slice(0, 120);
}

function pause(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
