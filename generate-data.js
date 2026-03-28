const fs = require('fs');

const LINES = [
  { id: 'bakerloo', name: 'Bakerloo', color: '#B36305' },
  { id: 'central', name: 'Central', color: '#DC241F' },
  { id: 'circle', name: 'Circle', color: '#FFD300' },
  { id: 'district', name: 'District', color: '#007D32' },
  { id: 'hammersmith-city', name: 'Hammersmith & City', color: '#F3A9BB' },
  { id: 'jubilee', name: 'Jubilee', color: '#A0A5A9' },
  { id: 'metropolitan', name: 'Metropolitan', color: '#9B0056' },
  { id: 'northern', name: 'Northern', color: '#1A1A1A' },
  { id: 'piccadilly', name: 'Piccadilly', color: '#003688' },
  { id: 'victoria', name: 'Victoria', color: '#0098D4' },
  { id: 'waterloo-city', name: 'Waterloo & City', color: '#95CDBA' }
];

const BASE = 'https://api.tfl.gov.uk';

async function fetchJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function main() {
  const stationMap = new Map();
  const routes = {};

  // Fetch station data and route data for each line
  for (const line of LINES) {
    console.log(`Fetching ${line.name}...`);

    // Stop points
    try {
      const stops = await fetchJSON(`${BASE}/Line/${line.id}/StopPoints`);
      for (const s of stops) {
        if (!stationMap.has(s.naptanId)) {
          const zone = s.additionalProperties?.find(p => p.key === 'Zone');
          stationMap.set(s.naptanId, {
            name: s.commonName.replace(' Underground Station', '').replace(' DLR Station', ''),
            lat: s.lat,
            lon: s.lon,
            lines: [line.id],
            zone: zone?.value || '?'
          });
        } else {
          const existing = stationMap.get(s.naptanId);
          if (!existing.lines.includes(line.id)) {
            existing.lines.push(line.id);
          }
        }
      }
    } catch (e) {
      console.warn(`  Failed to fetch stops for ${line.name}: ${e.message}`);
    }
    await sleep(400);

    // Route sequence (inbound + outbound)
    try {
      const inbound = await fetchJSON(`${BASE}/Line/${line.id}/Route/Sequence/inbound`);
      await sleep(400);
      let outbound = null;
      try {
        outbound = await fetchJSON(`${BASE}/Line/${line.id}/Route/Sequence/outbound`);
      } catch (e) {
        console.warn(`  Failed to fetch outbound routes for ${line.name}`);
      }
      await sleep(400);

      // Parse lineStrings from BOTH directions into coordinate arrays
      const rawSegments = [];
      for (const source of [inbound, outbound]) {
        if (!source) continue;
        for (const ls of (source.lineStrings || [])) {
          try {
            const parsed = JSON.parse(ls);
            for (const lineCoords of parsed) {
              if (lineCoords.length >= 2) rawSegments.push(lineCoords);
            }
          } catch (e) { /* skip malformed */ }
        }
      }

      // Deduplicate segments: if two segments share >60% of start/end points, keep the longer one
      function segKey(seg) {
        const s = seg[0], e = seg[seg.length - 1];
        return `${s[0].toFixed(4)},${s[1].toFixed(4)}-${e[0].toFixed(4)},${e[1].toFixed(4)}`;
      }
      function segKeyRev(seg) {
        const s = seg[seg.length - 1], e = seg[0];
        return `${s[0].toFixed(4)},${s[1].toFixed(4)}-${e[0].toFixed(4)},${e[1].toFixed(4)}`;
      }
      const seen = new Map();
      for (const seg of rawSegments) {
        const k = segKey(seg);
        const kr = segKeyRev(seg);
        const existing = seen.get(k) || seen.get(kr);
        if (!existing || seg.length > existing.length) {
          seen.set(k, seg);
        }
      }
      const coordinates = [...seen.values()];

      // Now connect nearby gaps: if end of segment A is close to start of segment B, merge them
      // Also build station-to-station fallback paths for remaining gaps
      function dist(a, b) {
        return Math.sqrt(Math.pow(a[0]-b[0], 2) + Math.pow(a[1]-b[1], 2));
      }

      // Sort segments to form connected chains where possible
      const used = new Set();
      const chains = [];
      for (let i = 0; i < coordinates.length; i++) {
        if (used.has(i)) continue;
        used.add(i);
        let chain = [...coordinates[i]];

        // Try to extend the chain forward
        let extended = true;
        while (extended) {
          extended = false;
          const chainEnd = chain[chain.length - 1];
          let bestIdx = -1, bestDist = 0.005; // ~500m threshold
          for (let j = 0; j < coordinates.length; j++) {
            if (used.has(j)) continue;
            const d = dist(chainEnd, coordinates[j][0]);
            if (d < bestDist) { bestDist = d; bestIdx = j; }
            // Also check reversed
            const dRev = dist(chainEnd, coordinates[j][coordinates[j].length - 1]);
            if (dRev < bestDist) { bestDist = dRev; bestIdx = -(j + 1); }
          }
          if (bestIdx >= 0) {
            used.add(bestIdx);
            chain = chain.concat(coordinates[bestIdx]);
            extended = true;
          } else if (bestIdx < -1) {
            const actualIdx = -(bestIdx + 1);
            used.add(actualIdx);
            chain = chain.concat([...coordinates[actualIdx]].reverse());
            extended = true;
          }
        }
        chains.push(chain);
      }

      // For any remaining disconnected segments, add straight-line connections using station positions
      const finalCoords = chains;

      // Extract branch structure
      const branches = [];
      for (const seq of (inbound.stopPointSequences || [])) {
        branches.push({
          branchId: seq.branchId,
          direction: 'inbound',
          stations: seq.stopPoint.map(sp => sp.id || sp.stationId || sp.naptanId)
        });
      }
      if (outbound) {
        for (const seq of (outbound.stopPointSequences || [])) {
          branches.push({
            branchId: seq.branchId + 100,
            direction: 'outbound',
            stations: seq.stopPoint.map(sp => sp.id || sp.stationId || sp.naptanId)
          });
        }
      }

      routes[line.id] = { coordinates: finalCoords, branches };
      console.log(`  ${line.name}: ${finalCoords.length} segments, ${finalCoords.reduce((s,c) => s+c.length, 0)} points`);
    } catch (e) {
      console.warn(`  Failed to fetch routes for ${line.name}: ${e.message}`);
      routes[line.id] = { coordinates: [], branches: [] };
    }
  }

  // Build journey times (default 120s for all adjacent pairs)
  const journeyTimes = {};
  for (const [lineId, route] of Object.entries(routes)) {
    for (const branch of route.branches) {
      for (let i = 0; i < branch.stations.length - 1; i++) {
        const from = branch.stations[i];
        const to = branch.stations[i + 1];
        if (!journeyTimes[`${from}-${to}`]) journeyTimes[`${from}-${to}`] = 120;
        if (!journeyTimes[`${to}-${from}`]) journeyTimes[`${to}-${from}`] = 120;
      }
    }
  }

  const output = {
    lines: LINES,
    stations: Object.fromEntries(stationMap),
    routes,
    journeyTimes,
    generated: new Date().toISOString()
  };

  fs.writeFileSync('tube-data.json', JSON.stringify(output));
  console.log(`\nDone! Wrote tube-data.json`);
  console.log(`  ${stationMap.size} stations`);
  console.log(`  ${Object.keys(routes).length} line routes`);
  console.log(`  ${Object.keys(journeyTimes).length} journey time pairs`);
}

main().catch(console.error);
