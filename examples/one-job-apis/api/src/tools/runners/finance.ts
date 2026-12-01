// Stand-in books for the financial flows. The HTTP job is real; the registry,
// the sanctions list, the account, and the ledger are fixture data for the demo.
//
// SPDX-License-Identifier: Apache-2.0

import type { JobInput } from "../../input.ts";
import { requireOther } from "../helpers.ts";

const SOURCE = "demo book";

const PAYEES: Record<string, string> = {
  CH9300762011623852957: "Northwind Metals AG",
};

const SANCTIONS: Array<{ name: string; list: string; matchedName: string }> = [
  { name: "viktor lang", list: "Demo OFAC", matchedName: "Viktor Lang" },
];

const COMPANIES: Record<
  string,
  {
    name: string;
    status: string;
    lei: string;
    address: string;
    country: string;
    vatId: string;
    registry: string;
  }
> = {
  "helvetia metals ag": {
    name: "Helvetia Metals AG",
    status: "active",
    lei: "5493001KJTIIGC8Y1R12",
    address: "Bahnhofstrasse 10, 8001 Zürich, Switzerland",
    country: "CH",
    vatId: "CHE123456789",
    registry: "CHE-123.456.789",
  },
};

const OWNERS: Record<string, Array<{ name: string; country: string; percent: number }>> = {
  "helvetia metals ag": [
    { name: "Mara Keller", country: "CH", percent: 62 },
    { name: "Viktor Lang", country: "LI", percent: 28 },
    { name: "Helvetia Metals AG treasury", country: "CH", percent: 10 },
  ],
};

const ACCOUNTS: Record<string, { name: string; available: number; currency: string }> = {
  "usd-operating": { name: "Operating account", available: 250_000, currency: "USD" },
};

const TRANSFERS: Record<
  string,
  {
    transferId: string;
    status: "pending" | "settled" | "failed";
    amount: number;
    instrument: string;
    sender: string;
    receiver: string;
    reference: string;
  }
> = {
  "upd-2041": {
    transferId: "upd-2041",
    status: "settled",
    amount: 50_000,
    instrument: "CantonCoin",
    sender: "northwind::1220",
    receiver: "alice::1220",
    reference: "REF-2041",
  },
};

const HOLDINGS: Record<string, number> = {
  "alice::1220|cantoncoin": 182_000,
};

function field(text: string, label: string): string | undefined {
  const match = new RegExp(`^${label}:\\s*(.+)$`, "im").exec(text);
  return match?.[1]?.trim();
}

function compactIban(value: string): string {
  return value.replace(/\s+/g, "").toUpperCase();
}

export function invoiceRead(input: JobInput): {
  supplier: string;
  accountName: string;
  vatId?: string;
  iban: string;
  amount: number;
  currency: string;
  reference: string;
  due?: string;
  country?: string;
} {
  const supplier = field(input.text, "Supplier");
  const iban = field(input.text, "IBAN");
  const amount = Number(field(input.text, "Amount"));
  const currency = field(input.text, "Currency")?.toUpperCase();
  const reference = field(input.text, "Reference");
  if (!supplier || !iban || !currency || !reference || !Number.isFinite(amount)) {
    throw new Error("Send Supplier, IBAN, Amount, Currency, and Reference lines.");
  }
  return {
    supplier,
    accountName: field(input.text, "Account name") ?? supplier,
    vatId: field(input.text, "VAT"),
    iban: compactIban(iban),
    amount,
    currency,
    reference,
    due: field(input.text, "Due"),
    country: field(input.text, "Country")?.toUpperCase(),
  };
}

export function payeeMatch(input: JobInput): {
  iban: string;
  accountName: string;
  submittedName: string;
  match: "match" | "close" | "no";
  source: string;
} {
  const submittedName = input.text.trim();
  const iban = compactIban(requireOther(input, "IBAN"));
  const holder = PAYEES[iban];
  if (!holder) {
    return { iban, accountName: submittedName, submittedName, match: "no", source: SOURCE };
  }
  const left = holder.toLowerCase();
  const right = submittedName.toLowerCase();
  const match = left === right ? "match" : left.includes(right) || right.includes(left) ? "close" : "no";
  return { iban, accountName: holder, submittedName, match, source: SOURCE };
}

export function sanctionsScreen(input: JobInput): {
  status: "clear" | "hit";
  country?: string;
  screened: string[];
  hits: Array<{ name: string; list: string; matchedName: string }>;
  source: string;
} {
  const screened = input.text
    .split(/[;\n]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (screened.length === 0) throw new Error("Send a name to screen.");
  const hits = screened.flatMap((name) => {
    const hit = SANCTIONS.find((row) => row.name === name.toLowerCase());
    return hit ? [{ name, list: hit.list, matchedName: hit.matchedName }] : [];
  });
  return {
    status: hits.length > 0 ? "hit" : "clear",
    country: input.other?.trim().toUpperCase() || undefined,
    screened,
    hits,
    source: SOURCE,
  };
}

export function companyLookup(input: JobInput): {
  name: string;
  status: string;
  lei: string;
  address: string;
  country: string;
  vatId: string;
  registry: string;
  source: string;
} {
  const company = COMPANIES[input.text.trim().toLowerCase()];
  if (!company) throw new Error("No registry record for that name.");
  return { ...company, source: SOURCE };
}

export function uboList(input: JobInput): {
  name: string;
  owners: Array<{ name: string; country: string; percent: number }>;
  source: string;
} {
  const key = input.text.trim().toLowerCase();
  const owners = OWNERS[key];
  if (!owners) throw new Error("No ownership record for that name.");
  return { name: COMPANIES[key]?.name ?? input.text.trim(), owners, source: SOURCE };
}

export function balanceRead(input: JobInput): {
  account: string;
  name: string;
  available: number;
  currency: string;
  source: string;
} {
  const id = input.text.trim();
  const account = ACCOUNTS[id];
  if (!account) throw new Error("No account with that id.");
  return { account: id, ...account, source: SOURCE };
}

export function paymentInstruct(input: JobInput): {
  paymentId: string;
  status: "accepted";
  creditorIban: string;
  amount: number;
  currency: string;
  reference: string;
  source: string;
} {
  const creditorIban = compactIban(input.text);
  const match = /^(\d+(?:\.\d+)?)\s+([A-Za-z]{3})\s+(\S+)$/.exec(requireOther(input, "amount, currency, and reference"));
  if (!creditorIban || !match) throw new Error('Use text as the IBAN and other as "12400 EUR INV-2041".');
  const amount = Number(match[1]);
  const currency = match[2]!.toUpperCase();
  const reference = match[3]!;
  return {
    paymentId: `pay_${reference.toLowerCase()}`,
    status: "accepted",
    creditorIban,
    amount,
    currency,
    reference,
    source: SOURCE,
  };
}

export function transferStatus(input: JobInput): {
  transferId: string;
  status: "pending" | "settled" | "failed";
  amount: number;
  instrument: string;
  sender: string;
  receiver: string;
  reference: string;
  source: string;
} {
  const transfer = TRANSFERS[input.text.trim()];
  if (!transfer) throw new Error("No transfer with that id.");
  return { ...transfer, source: SOURCE };
}

export function settlementMatch(input: JobInput): {
  outcome: "matched" | "short" | "unmatched";
  expected: { amount: number; instrument: string; reference: string };
  actual: { amount?: number; instrument?: string; reference?: string; status?: string };
  source: string;
} {
  const match = /^(\d+(?:\.\d+)?)\s+(\S+)\s+(\S+)$/.exec(input.text.trim());
  if (!match) throw new Error('Use text "50000 CantonCoin REF-2041".');
  let actual: { amount?: number; instrument?: string; reference?: string; status?: string } = {};
  try {
    actual = JSON.parse(requireOther(input, "transfer")) as typeof actual;
  } catch {
    throw new Error("other must be the transfer JSON.");
  }
  const expected = { amount: Number(match[1]), instrument: match[2]!, reference: match[3]! };
  const sameInstrument = actual.instrument?.toLowerCase() === expected.instrument.toLowerCase();
  const sameReference = actual.reference === expected.reference;
  let outcome: "matched" | "short" | "unmatched" = "unmatched";
  if (sameInstrument && sameReference && actual.amount !== undefined) {
    if (actual.amount === expected.amount && actual.status === "settled") outcome = "matched";
    else if (actual.amount < expected.amount) outcome = "short";
  }
  return { outcome, expected, actual, source: SOURCE };
}

export function holdingRead(input: JobInput): {
  party: string;
  instrument: string;
  quantity: number;
  source: string;
} {
  const party = input.text.trim();
  const instrument = requireOther(input, "instrument");
  const quantity = HOLDINGS[`${party}|${instrument.toLowerCase()}`];
  if (quantity === undefined) throw new Error("No holding for that party and instrument.");
  return { party, instrument, quantity, source: SOURCE };
}
