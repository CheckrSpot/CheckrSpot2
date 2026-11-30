import { Capacitor } from '@capacitor/core';
import {
  CapacitorSQLite,
  SQLiteConnection,
  type SQLiteDBConnection,
} from '@capacitor-community/sqlite';
import type { Place } from './geocoder';

/** A persisted location reading, as stored in the `readings` table. */
export interface Reading {
  id: number;
  latitude: number;
  longitude: number;
  /** Metres; null when unknown (photos often don't record it). */
  accuracy: number | null;
  /** Metres; null when the device does not report elevation. */
  elevation: number | null;
  /** Epoch milliseconds, from Position.timestamp or the photo's capture time. */
  recordedAt: number;
  /** The ID scanned from the QR code at this location; at most MAX_CODE_LENGTH characters. */
  code: string;
  /** Free text entered by the user; null when left blank. */
  locality: string | null;
  /** Second line of the locality; null when left blank. */
  locality2: string | null;
  /** Free text entered by the user; null when left blank. */
  taxon: string | null;
  /** Who collected the specimen; null when left blank. */
  collector: string | null;
  /** From reverse geocoding, e.g. "US-AZ, Pima Co."; null until looked up, or if the service had no name. */
  region: string | null;
  /**
   * The reverse-geocoding result, kept for export; null until looked up.
   * `source` is `manual`, with null details, when the user typed the region.
   */
  place: Pick<Place, 'source' | 'details'> | null;
}

/** The user-supplied fields of a reading, saved alongside its location fix. */
export type ReadingDetails = Pick<Reading, 'code' | 'locality' | 'locality2' | 'taxon' | 'collector'>;

/** Where and when a reading was taken: a live GPS fix, or an imported photo's metadata. */
export type Fix = Pick<Reading, 'latitude' | 'longitude' | 'accuracy' | 'elevation' | 'recordedAt'>;

/** The persistence surface the app depends on. Backed by SQLite natively, stubbed on web. */
export interface ReadingsStore {
  init(): Promise<void>;
  insertReading(fix: Fix, details: ReadingDetails): Promise<void>;
  getReadings(limit?: number, offset?: number): Promise<Reading[]>;
  getReadingCount(): Promise<number>;
  deleteReadings(ids: number[]): Promise<void>;
  /** Replace every field of the reading with this id. */
  updateReading(r: Reading): Promise<void>;
  setPlace(id: number, place: Place): Promise<void>;
}

const DB_NAME = 'readings';
const DB_VERSION = 1;

/** Longest ID we accept from a scanned QR code. */
export const MAX_CODE_LENGTH = 25;

// Versioned schema. Until the first release, edit version 1 in place (and
// reinstall the app to recreate the database). After that, add migrations as
// new { toVersion, statements } entries and bump DB_VERSION — never edit an
// existing entry.
const UPGRADE_STATEMENTS = [
  {
    toVersion: 1,
    statements: [
      `CREATE TABLE IF NOT EXISTS readings (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        latitude    REAL    NOT NULL,
        longitude   REAL    NOT NULL,
        accuracy    REAL,
        elevation   REAL,
        recorded_at INTEGER NOT NULL,
        code        TEXT    NOT NULL CHECK (length(code) <= ${MAX_CODE_LENGTH}),
        locality    TEXT,
        locality2   TEXT,
        taxon       TEXT,
        collector   TEXT,
        region        TEXT,
        place_source  TEXT,
        place_details TEXT
      );`,
      `CREATE INDEX IF NOT EXISTS idx_readings_recorded_at
         ON readings(recorded_at);`,
    ],
  },
];

interface ReadingRow {
  id: number;
  latitude: number;
  longitude: number;
  accuracy: number | null;
  elevation: number | null;
  recorded_at: number;
  code: string;
  locality: string | null;
  locality2: string | null;
  taxon: string | null;
  collector: string | null;
  region: string | null;
  place_source: string | null;
  place_details: string | null;
}

function rowToReading(r: ReadingRow): Reading {
  return {
    id: r.id,
    latitude: r.latitude,
    longitude: r.longitude,
    accuracy: r.accuracy,
    elevation: r.elevation,
    recordedAt: r.recorded_at,
    code: r.code,
    locality: r.locality,
    locality2: r.locality2,
    taxon: r.taxon,
    collector: r.collector,
    region: r.region,
    place:
      r.place_source != null
        ? { source: r.place_source, details: JSON.parse(r.place_details ?? 'null') }
        : null,
  };
}

/** Real SQLite-backed store for native (iOS/Android) platforms. */
class SqliteReadingsStore implements ReadingsStore {
  private sqlite = new SQLiteConnection(CapacitorSQLite);
  private db: SQLiteDBConnection | null = null;

  async init(): Promise<void> {
    await this.sqlite.addUpgradeStatement(DB_NAME, UPGRADE_STATEMENTS);

    // Native connections outlive the web view: iOS can kill its content
    // process in the background and Capacitor reloads the page, leaving the
    // native side with a connection this page doesn't know about, so
    // createConnection would fail ("already exists"). The consistency check
    // closes native connections missing from the JS side; isConnection then
    // only reports ones that are really usable.
    const consistent = (await this.sqlite.checkConnectionsConsistency()).result;
    const isConn = consistent && (await this.sqlite.isConnection(DB_NAME, false)).result;
    this.db = isConn
      ? await this.sqlite.retrieveConnection(DB_NAME, false)
      : await this.sqlite.createConnection(DB_NAME, false, 'no-encryption', DB_VERSION, false);

    await this.db.open();
  }

  private conn(): SQLiteDBConnection {
    if (!this.db) throw new Error('ReadingsStore not initialized — call init() first.');
    return this.db;
  }

  async insertReading(fix: Fix, details: ReadingDetails): Promise<void> {
    await this.conn().run(
      `INSERT INTO readings
         (latitude, longitude, accuracy, elevation, recorded_at, code, locality, locality2, taxon, collector)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      [
        fix.latitude,
        fix.longitude,
        fix.accuracy,
        fix.elevation,
        fix.recordedAt,
        details.code,
        details.locality,
        details.locality2,
        details.taxon,
        details.collector,
      ],
    );
  }

  async getReadings(limit = 10, offset = 0): Promise<Reading[]> {
    const res = await this.conn().query(
      `SELECT id, latitude, longitude, accuracy, elevation, recorded_at, code, locality, locality2,
              taxon, collector, region, place_source, place_details
         FROM readings
         ORDER BY recorded_at DESC
         LIMIT ? OFFSET ?;`,
      [limit, offset],
    );
    return ((res.values ?? []) as ReadingRow[]).map(rowToReading);
  }

  async getReadingCount(): Promise<number> {
    const res = await this.conn().query(`SELECT COUNT(*) AS n FROM readings;`);
    return ((res.values?.[0] as { n: number } | undefined)?.n) ?? 0;
  }

  async deleteReadings(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    await this.conn().run(`DELETE FROM readings WHERE id IN (${placeholders});`, ids);
  }

  async updateReading(r: Reading): Promise<void> {
    await this.conn().run(
      `UPDATE readings
          SET latitude = ?, longitude = ?, accuracy = ?, elevation = ?, recorded_at = ?, code = ?,
              locality = ?, locality2 = ?, taxon = ?, collector = ?,
              region = ?, place_source = ?, place_details = ?
        WHERE id = ?;`,
      [
        r.latitude,
        r.longitude,
        r.accuracy,
        r.elevation,
        r.recordedAt,
        r.code,
        r.locality,
        r.locality2,
        r.taxon,
        r.collector,
        r.region,
        r.place?.source ?? null,
        r.place ? JSON.stringify(r.place.details) : null,
        r.id,
      ],
    );
  }

  async setPlace(id: number, place: Place): Promise<void> {
    await this.conn().run(
      `UPDATE readings SET region = ?, place_source = ?, place_details = ? WHERE id = ?;`,
      [place.region, place.source, JSON.stringify(place.details), id],
    );
  }
}

/**
 * In-memory stub used on web so `npm run dev` runs without the jeep-sqlite/wasm
 * setup. Data does NOT persist across reloads. Swap for a jeep-sqlite-backed
 * store if real browser persistence is needed for a demo.
 */
class WebStubReadingsStore implements ReadingsStore {
  private rows: Reading[] = [];
  private nextId = 1;

  async init(): Promise<void> {
    console.warn(
      '[db] Using in-memory web stub — readings will not persist across reloads. ' +
        'Native builds (iOS/Android) use SQLite.',
    );
  }

  async insertReading(fix: Fix, details: ReadingDetails): Promise<void> {
    this.rows.push({
      id: this.nextId++,
      ...fix,
      ...details,
      region: null,
      place: null,
    });
  }

  async getReadings(limit = 10, offset = 0): Promise<Reading[]> {
    return [...this.rows]
      .sort((a, b) => b.recordedAt - a.recordedAt)
      .slice(offset, offset + limit);
  }

  async getReadingCount(): Promise<number> {
    return this.rows.length;
  }

  async deleteReadings(ids: number[]): Promise<void> {
    const doomed = new Set(ids);
    this.rows = this.rows.filter((r) => !doomed.has(r.id));
  }

  async updateReading(r: Reading): Promise<void> {
    const i = this.rows.findIndex((x) => x.id === r.id);
    if (i >= 0) this.rows[i] = { ...r };
  }

  async setPlace(id: number, place: Place): Promise<void> {
    const row = this.rows.find((r) => r.id === id);
    if (row) Object.assign(row, { region: place.region, place: { source: place.source, details: place.details } });
  }
}

let store: ReadingsStore | null = null;

/** Returns the singleton store, initializing it on first call. */
export async function getStore(): Promise<ReadingsStore> {
  if (store) return store;
  store = Capacitor.isNativePlatform()
    ? new SqliteReadingsStore()
    : new WebStubReadingsStore();
  await store.init();
  return store;
}
