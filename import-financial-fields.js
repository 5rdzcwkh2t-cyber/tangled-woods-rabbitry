// This detects labelled bookkeeping fields. Free-text notes still need review.
export function isFinancialImportField(key) {
  const label = key.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (["sold kits", "ready for sale"].includes(label)) return false;
  return /\b(?:sale|sales|sold|payment|payments|expense|expenses|deposit|deposits|refund|refunds|price|pricing|cost|costs|fee|fees|revenue|income|balance|balances|bookkeeping|financial|finance|buyer|invoice|invoices|transaction|transactions|reservation|reservations|currency|tax)\b/.test(label) ||
    /^(?:kitreservation|purchaseprice|saleprice|paymenthistory|amountpaid|amountdue|amountcents|cashreceived)$/.test(label.replace(/ /g, ""));
}
