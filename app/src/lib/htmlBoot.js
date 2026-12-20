// QuickJS has no browser globals. The DOM parser needs this to decode
// its built-in character reference table before any document loads.
globalThis.atob = text => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let bits = 0, count = 0, result = "";
  for (const c of text.replace(/\s+|=+$/g, "")) {
    const value = alphabet.indexOf(c);
    if (value < 0) throw new RangeError();
    bits = (bits << 6) | value;
    count += 6;
    if (count >= 8) {
      count -= 8;
      result += String.fromCharCode((bits >> count) & 255);
    }
  }
  return result;
};
// Only the parser's ungrouped CSS number formatter is needed here.
globalThis.Intl = { NumberFormat: class { format(value) { return String(+value.toFixed(6)); } } };
