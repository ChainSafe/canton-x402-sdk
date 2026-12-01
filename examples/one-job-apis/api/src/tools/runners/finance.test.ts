import { describe, expect, it } from "vitest";

import { ibanParse } from "./fact.ts";
import {
  balanceRead,
  companyLookup,
  holdingRead,
  invoiceRead,
  payeeMatch,
  paymentInstruct,
  sanctionsScreen,
  settlementMatch,
  transferStatus,
  uboList,
} from "./finance.ts";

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

describe("financial jobs", () => {
  it("reads a supplier invoice, confirms the payee, and accepts the payment", () => {
    const invoice = invoiceRead({ text: INVOICE });
    expect(invoice).toMatchObject({
      supplier: "Northwind Metals AG",
      amount: 12400,
      currency: "EUR",
      reference: "INV-2041",
      iban: "CH9300762011623852957",
    });
    expect(ibanParse({ text: invoice.iban }).valid).toBe(true);
    expect(payeeMatch({ text: invoice.accountName, other: invoice.iban }).match).toBe("match");
    expect(sanctionsScreen({ text: invoice.supplier, other: invoice.country }).status).toBe("clear");
    expect(balanceRead({ text: "usd-operating" })).toMatchObject({ available: 250000, currency: "USD" });
    expect(
      paymentInstruct({ text: invoice.iban, other: `${invoice.amount} ${invoice.currency} ${invoice.reference}` }),
    ).toMatchObject({ paymentId: "pay_inv-2041", status: "accepted" });
  });

  it("onboards Helvetia Metals and flags an owner", () => {
    const company = companyLookup({ text: "Helvetia Metals AG" });
    const owners = uboList({ text: company.name });
    const names = owners.owners.map((owner) => owner.name).filter((name) => name !== "Helvetia Metals AG treasury");
    expect(sanctionsScreen({ text: company.name, other: company.country }).status).toBe("clear");
    const screened = sanctionsScreen({ text: names.join("; "), other: "CH" });
    expect(screened.status).toBe("hit");
    expect(screened.hits[0]).toMatchObject({ name: "Viktor Lang", list: "Demo OFAC" });
  });

  it("matches a settled Canton Coin transfer and reads the holding", () => {
    const transfer = transferStatus({ text: "upd-2041" });
    expect(transfer.status).toBe("settled");
    expect(settlementMatch({ text: "50000 CantonCoin REF-2041", other: JSON.stringify(transfer) }).outcome).toBe(
      "matched",
    );
    expect(holdingRead({ text: transfer.receiver, other: transfer.instrument }).quantity).toBe(182000);
  });
});
