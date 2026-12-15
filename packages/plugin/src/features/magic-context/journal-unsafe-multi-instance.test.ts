/// <reference types="bun-types" />

import { afterEach, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    clearJournalWriteBarrier,
    Database,
    getJournalWriteBarrier,
    JournalUnsafeStoreError,
    withAsyncPrivilegedWriter,
    withPrivilegedWriter,
} from "../../shared/sqlite";
import { closeQuietly } from "../../shared/sqlite-helpers";
import { createTestTempDirFromPath } from "../../shared/test-temp-dir";
import {
    __runJournalConversionRetryForTests,
    applyContextJournalMode,
    initializeDatabase,
} from "./storage-db";
import { __resetMountTableReaderForTests, __setMountTableReaderForTests } from "./wal-filesystem";

const VIRTIOFS = "/dev/root / virtiofs rw,relatime 0 0\n";
const LOCAL_DISK = "/dev/sda1 / ext4 rw,relatime 0 0\n";

const roots: string[] = [];

function fixtureStore(name = "context.db"): string {
    const root = createTestTempDirFromPath(join(tmpdir(), "mc-journal-unsafe-"));
    roots.push(root);
    return join(root, name);
}

/**
 * The managed-write privilege table a production store carries (migration v45+).
 * Creating it here keeps the fixture on the writer path without replaying every
 * migration, which this test has no interest in.
 */
function createPrivilegeTable(db: Database): void {
    db.exec(`CREATE TABLE IF NOT EXISTS context_privilege_state (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1))
    )`);
}

function modeName(db: Database): string {
    const row = db.prepare("PRAGMA journal_mode").get() as Record<string, unknown>;
    return String(row.journal_mode ?? Object.values(row)[0]).toLowerCase();
}

function syncName(db: Database): number {
    const row = db.prepare("PRAGMA synchronous").get() as Record<string, unknown>;
    return Number(Object.values(row)[0]);
}

function integrity(db: Database): string {
    const row = db.prepare("PRAGMA integrity_check").get() as Record<string, unknown>;
    return String(Object.values(row)[0]);
}

/** Hold a read transaction open on the same store, as a sibling harness does mid-turn. */
function holdReadTransaction(dbPath: string): Database {
    const blocker = new Database(dbPath);
    blocker.exec("BEGIN");
    blocker.prepare("SELECT count(*) AS rows FROM probe").get();
    return blocker;
}

function releaseReadTransaction(blocker: Database): void {
    blocker.exec("COMMIT");
    closeQuietly(blocker);
}

afterEach(() => {
    __resetMountTableReaderForTests();
    delete process.env.MAGIC_CONTEXT_JOURNAL_MODE;
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("several harnesses sharing a store that cannot support WAL", () => {
    describe("#given a store in WAL and a sibling holding a read transaction", () => {
        it("#when an opener runs #then writes are held, the file survives, and the store converts once the sibling pauses", async () => {
            const dbPath = fixtureStore();
            __setMountTableReaderForTests(() => VIRTIOFS);
            const db = new Database(dbPath);
            try {
                initializeDatabase(db, 5000, undefined, dbPath);
                createPrivilegeTable(db);
                db.exec("CREATE TABLE probe(id INTEGER PRIMARY KEY, value TEXT)");
                db.exec("INSERT INTO probe(id, value) VALUES (1, 'row-1')");
                // Put the file back where an older build, a CLI tool or a dashboard
                // leaves it, then let a sibling open its own read transaction.
                db.exec("PRAGMA journal_mode=WAL");
                db.exec("PRAGMA synchronous=NORMAL");
                expect(modeName(db)).toBe("wal");

                const blocker = holdReadTransaction(dbPath);
                try {
                    applyContextJournalMode(db, dbPath);

                    // The conversion needs the exclusive lock, and a held read
                    // transaction refuses it immediately: writes stay held instead of
                    // writing WAL pages on a filesystem that cannot keep them coherent.
                    expect(modeName(db)).toBe("wal");
                    const barrier = getJournalWriteBarrier(db);
                    expect(barrier?.filesystem).toBe("virtiofs");
                    expect(barrier?.path).toBe(dbPath);
                    expect(barrier?.mode).toBe("wal");
                    expect(() => withPrivilegedWriter(db, () => 1)).toThrow(
                        JournalUnsafeStoreError,
                    );
                    await expect(withAsyncPrivilegedWriter(db, () => 1)).rejects.toThrow(
                        JournalUnsafeStoreError,
                    );
                    expect(() =>
                        db.exec("INSERT INTO probe(id, value) VALUES (2, 'held')"),
                    ).toThrow();

                    const reader = new Database(dbPath, { readonly: true });
                    try {
                        // Reads keep working while writes are held, and the file is intact.
                        expect(
                            (
                                reader.prepare("SELECT count(*) AS rows FROM probe").get() as {
                                    rows: number;
                                }
                            ).rows,
                        ).toBe(1);
                        expect(integrity(reader)).toBe("ok");
                    } finally {
                        closeQuietly(reader);
                    }
                } finally {
                    releaseReadTransaction(blocker);
                }

                // With the sibling quiet, the pending retry wins the lock.
                expect(__runJournalConversionRetryForTests(db)).toBe(true);
                expect(modeName(db)).toBe("delete");
                expect(getJournalWriteBarrier(db)).toBeNull();
                // FULL, not NORMAL: NORMAL is corruption-safe only because of WAL.
                expect(syncName(db)).toBe(2);
                expect(() =>
                    withPrivilegedWriter(db, () => {
                        db.exec("INSERT INTO probe(id, value) VALUES (3, 'resumed')");
                    }),
                ).not.toThrow();
                expect(
                    (db.prepare("SELECT count(*) AS rows FROM probe").get() as { rows: number })
                        .rows,
                ).toBe(2);
                expect(integrity(db)).toBe("ok");
            } finally {
                closeQuietly(db);
            }
        });
    });

    describe("#given a store already on the rollback journal and a sibling reading", () => {
        it("#when an opener runs #then no write barrier is installed and both connections write", () => {
            const dbPath = fixtureStore("steady.db");
            __setMountTableReaderForTests(() => VIRTIOFS);
            const first = new Database(dbPath);
            const second = new Database(dbPath);
            const blocker = new Database(dbPath);
            try {
                initializeDatabase(first, 5000, undefined, dbPath);
                createPrivilegeTable(first);
                first.exec("CREATE TABLE probe(id INTEGER PRIMARY KEY)");
                for (const handle of [first, second]) {
                    applyContextJournalMode(handle, dbPath);
                    expect(getJournalWriteBarrier(handle)).toBeNull();
                }
                // Even with a sibling mid-read, a store already on the rollback
                // journal needs no conversion and therefore installs no barrier.
                blocker.exec("BEGIN");
                blocker.prepare("SELECT count(*) AS rows FROM probe").get();
                applyContextJournalMode(second, dbPath);
                expect(getJournalWriteBarrier(second)).toBeNull();
                blocker.exec("COMMIT");
                withPrivilegedWriter(second, () => {
                    second.exec("INSERT INTO probe(id) VALUES (9)");
                });
                expect(modeName(second)).toBe("delete");
            } finally {
                closeQuietly(blocker);
                closeQuietly(first);
                closeQuietly(second);
            }
        });
    });

    describe("#given an opener that does not name its store", () => {
        it("#when it runs #then it neither asserts WAL nor switches the mode it found", () => {
            const dbPath = fixtureStore("pathless.db");
            __setMountTableReaderForTests(() => VIRTIOFS);
            const db = new Database(dbPath);
            try {
                applyContextJournalMode(db, dbPath);
                expect(modeName(db)).toBe("delete");

                // A pathless opener cannot vouch for the filesystem under the file, so it
                // must not put a shared store back into WAL — the defect the migration
                // worker shipped with on every upgrade.
                initializeDatabase(db);
                expect(modeName(db)).toBe("delete");
                expect(getJournalWriteBarrier(db)).toBeNull();
                createPrivilegeTable(db);
                expect(() =>
                    withPrivilegedWriter(db, () => {
                        db.exec("CREATE TABLE after_pathless(id INTEGER)");
                    }),
                ).not.toThrow();
            } finally {
                closeQuietly(db);
            }
        });
    });

    describe("#given MAGIC_CONTEXT_JOURNAL_MODE", () => {
        it("#when it is delete on a mount that reads as safe #then the store still uses the rollback journal", () => {
            const dbPath = fixtureStore("forced.db");
            process.env.MAGIC_CONTEXT_JOURNAL_MODE = "delete";
            __setMountTableReaderForTests(() => LOCAL_DISK);
            const db = new Database(dbPath);
            try {
                initializeDatabase(db, 5000, undefined, dbPath);
                expect(modeName(db)).toBe("delete");
                expect(syncName(db)).toBe(2);
                expect(getJournalWriteBarrier(db)).toBeNull();
            } finally {
                closeQuietly(db);
            }
        });

        it("#when it is wal on a mount that cannot support it #then detection is not weakened", () => {
            const dbPath = fixtureStore("notweakened.db");
            process.env.MAGIC_CONTEXT_JOURNAL_MODE = "wal";
            __setMountTableReaderForTests(() => VIRTIOFS);
            const db = new Database(dbPath);
            try {
                db.exec("PRAGMA journal_mode=WAL");
                applyContextJournalMode(db, dbPath);
                expect(modeName(db)).toBe("delete");
                expect(getJournalWriteBarrier(db)).toBeNull();
            } finally {
                clearJournalWriteBarrier(db);
                closeQuietly(db);
            }
        });
    });
});
