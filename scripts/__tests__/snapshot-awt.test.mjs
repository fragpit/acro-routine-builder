import { describe, expect, it, vi } from 'vitest';
import { extractPilots, mapCompetitionToProgram } from '../../src/io/awt-mapping';
import {
  fetchCompetitionSnapshot,
  retainArchivedFlights,
  snapshotComparisonHash,
} from '../snapshot-awt.mjs';

describe('fetchCompetitionSnapshot', () => {
  it('joins zero-based runs and keeps flight data usable by the importer', async () => {
    const id = 'test-id';
    const code = 'test-competition';
    const pilot = { civlid: 123, name: 'Pilot' };
    const results = { overall: [{ pilot, score: 20.4 }] };
    const flights = (baseTrick, technical, notes = []) => [{
      pilot,
      tricks: [{
        name: `twisted left ${baseTrick}`,
        base_trick: baseTrick,
        uniqueness: ['left'],
        bonuses: [{ name: 'twisted', bonus: 2.5 }],
      }],
      final_marks: { judges_mark: { technical, choreography: 7.1 }, notes },
    }];
    const responses = new Map([
      [`/api/v1/competitions/${code}`, {
        id, code, state: 'closed', results, runs: [{ index: 1 }, { index: 0 }],
      }],
      [`/api/v1/competitions/${code}/runs/0`, {
        index: 0, results, flights: flights('SAT', 8.1, ['Run note']),
      }],
      [`/api/v1/competitions/${code}/runs/1`, {
        index: 1, results, flights: flights('Tumbling', 8.3),
      }],
    ]);
    const fetch = vi.fn(async (url) => {
      const body = responses.get(new URL(url).pathname);
      if (!body) throw new Error(`Unexpected request to ${url}`);
      return Response.json(body);
    });
    vi.stubGlobal('fetch', fetch);
    try {
      const snapshot = await fetchCompetitionSnapshot({ id, code });

      expect(snapshot._id).toBe(id);
      expect(extractPilots(snapshot)).toEqual([
        { civlid: 123, name: 'Pilot', runCount: 2, score: 20.4 },
      ]);
      const { program, accuracy, unmapped } = mapCompetitionToProgram(snapshot, pilot.civlid);
      expect(program.runs.map((run) => run.tricks[0])).toMatchObject([
        { manoeuvreId: 'sat', side: 'L', selectedBonuses: ['twisted'] },
        { manoeuvreId: 'tumbling', side: 'L', selectedBonuses: ['twisted'] },
      ]);
      expect(program.notes).toBe('Run 1: Run note');
      expect(accuracy).toMatchObject({
        overallScore: 20.4, judgeChoreoAvg: 7.1, tq: 80, cq: 70, runsUsed: 2,
      });
      expect(accuracy.judgeTechAvg).toBeCloseTo(8.2);
      expect(unmapped).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('retainArchivedFlights', () => {
  it('keeps archived tricks and marks across refreshes and prefers fresh flights', () => {
    const pilot = { civlid: 123, name: 'Pilot' };
    const archivedFlight = {
      pilot,
      tricks: [{ name: 'left SAT', base_trick: 'SAT', uniqueness: ['left'] }],
      final_marks: {
        judges_mark: { technical: 8.1, choreography: 7.2 },
        notes: ['Archived note'],
      },
    };
    const freshFlight = {
      ...archivedFlight,
      final_marks: { judges_mark: { technical: 8.9, choreography: 7.8 } },
    };
    const competition = (...runs) => ({
      _id: 'test-id',
      results: {
        results: { overall: [{ pilot, score: 20.4 }] },
        runs_results: runs.map((flights) => ({ results: { overall: flights } })),
      },
    });
    const previous = competition([archivedFlight], [archivedFlight]);
    const firstRefresh = competition([freshFlight], []);

    expect(retainArchivedFlights(firstRefresh, previous)).toBe(1);
    expect(firstRefresh.results.runs_results).toEqual([
      { results: { overall: [freshFlight] } },
      { results: { overall: [archivedFlight] } },
    ]);
    const nextRefresh = competition([freshFlight], []);
    expect(retainArchivedFlights(nextRefresh, firstRefresh)).toBe(1);
    expect(retainArchivedFlights(nextRefresh, firstRefresh)).toBe(0);

    const { program, accuracy } = mapCompetitionToProgram(nextRefresh, pilot.civlid);
    expect(program.runs[1].tricks).toMatchObject([{ manoeuvreId: 'sat', side: 'L' }]);
    expect(program.notes).toBe('Run 2: Archived note');
    expect(accuracy).toMatchObject({ overallScore: 20.4, tq: 90, cq: 80, runsUsed: 2 });
  });
});

describe('snapshotComparisonHash', () => {
  it('ignores last_update recursively and object key order', () => {
    const previous = {
      pilots: [
        {
          civlid: 123,
          name: 'Pilot',
          last_update: '2026-06-12T05:57:48.601789',
        },
      ],
      state: 'closed',
    };
    const next = {
      state: 'closed',
      pilots: [
        {
          last_update: '2026-06-19T11:51:41.288732',
          name: 'Pilot',
          civlid: 123,
        },
      ],
    };

    expect(snapshotComparisonHash(previous)).toBe(snapshotComparisonHash(next));
  });

  it('detects meaningful nested changes', () => {
    const previous = { judges: [{ level: 'trainee' }] };
    const next = { judges: [{ level: 'certified' }] };

    expect(snapshotComparisonHash(previous)).not.toBe(
      snapshotComparisonHash(next),
    );
  });
});
