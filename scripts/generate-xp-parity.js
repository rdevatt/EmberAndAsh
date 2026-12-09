const fs = require('fs');
const path = require('path');
const xp = require('../game/character/xp.js');
const levels = [
    ...new Set([
        ...Array.from({length: 201},(_, i) => i + 1),
        ...Array.from({length: 100}, (_, i) => (i + 1) * 997),
        202, 2500, 10000, 100000, 100001])].sort((a, b) => a - b);
const rows = levels.map(level => {
	const total = BigInt(xp.getXPForLevel(level));
	return {
        level,
        xp: total.toString(),
        below: total === 0n ? null : xp.getPlayerLevel(String(total - 1n)),
        at: xp.getPlayerLevel(String(total)),
        above: xp.getPlayerLevel(String(total + 1n))};
});
const output = path.join(__dirname, '../EmberAndAsh/EmberAndAshTests/XPParity.json');
fs.writeFileSync(output, JSON.stringify(rows, null, 2));
console.log("Generated " + rows.length + " reference cases");
console.log(rows.find(row => row.level === 100000));
