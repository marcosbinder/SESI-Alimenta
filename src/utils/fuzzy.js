// utils/fuzzy.js
const MAX_FUZZY_LEN = 200;

function calcularSimilaridade(s1, s2) {
  const a = String(s1 || '').toLowerCase().trim().slice(0, MAX_FUZZY_LEN);
  const b = String(s2 || '').toLowerCase().trim().slice(0, MAX_FUZZY_LEN);
  let longer = a;
  let shorter = b;
  if (a.length < b.length) {
    longer = b;
    shorter = a;
  }
  const longerLength = longer.length;
  if (longerLength === 0) return 1.0;
  const costs = new Array(longerLength + 1);
  for (let i = 0; i <= shorter.length; i++) {
    let lastValue = i;
    for (let j = 0; j <= longerLength; j++) {
      if (i === 0) costs[j] = j;
      else if (j > 0) {
        let newValue = costs[j - 1];
        if (shorter.charAt(i - 1) !== longer.charAt(j - 1)) {
          newValue = Math.min(Math.min(newValue, lastValue), costs[j]) + 1;
        }
        costs[j - 1] = lastValue;
        lastValue = newValue;
      }
    }
    if (i > 0) costs[longerLength] = lastValue;
  }
  return (longerLength - costs[longerLength]) / parseFloat(longerLength);
}

module.exports = { calcularSimilaridade };
