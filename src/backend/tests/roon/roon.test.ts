import chai, { expect } from "chai";
import asPromised from "chai-as-promised";
import { loggerTest } from "@foxxmd/logging";
import dayjs from "dayjs";
import EventEmitter from "events";
import { promises as fs } from "node:fs";
import path from "path";
import { afterEach, describe, it } from "mocha";
import withLocalTmpDir from "with-local-tmp-dir";
import ScrobbleSources from "../../sources/ScrobbleSources.js";
import RoonApiSource from "../../sources/RoonApiSource.js";
import { RoonSourceData } from "../../common/infrastructure/config/source/roon.js";
import { RoonApiAdapter } from "../../common/vendor/roon/RoonApiAdapter.js";
import {
    RoonBrowseItem,
    RoonBrowseLoadOptions,
    RoonBrowseOptions,
    RoonZone,
} from "../../common/vendor/roon/interfaces.js";

chai.use(asPromised);

const createSource = async (data: RoonSourceData = {}) => {
    const source = new RoonApiSource('Test', {
        data,
        options: {}
    }, { localUrl: new URL('http://test'), configDir: 'test', logger: loggerTest, version: 'test' }, new EventEmitter());
    await source.buildInitData();
    return source;
}

const validZone: RoonZone = {
    zone_id: 'zone-1',
    display_name: 'Office',
    state: 'playing',
    outputs: [{output_id: 'out-1', zone_id: 'zone-1', display_name: 'Office Speaker'}],
    now_playing: {
        seek_position: 42,
        length: 300,
        three_line: {
            line1: 'Track Name',
            line2: 'Artist One & Artist Two',
            line3: 'Album Name'
        },
        item_key: 'track-1'
    }
};

const createHistoryItem = (overrides: Partial<RoonBrowseItem> = {}): RoonBrowseItem => ({
    title: 'Track Name',
    subtitle: 'Artist One & Artist Two • Album Name • 2026-03-06T17:00:00Z',
    item_key: 'track-1',
    duration: 300,
    ...overrides,
});

const createBrowseService = (itemsByLevel: Record<number, RoonBrowseItem[]>, itemToLevel: Record<string, number>, failFirstLoad = false) => {
    let currentLevel = 0;
    let loadCalls = 0;

    return {
        browse(opts: RoonBrowseOptions, cb: (error: string | false, body: any) => void) {
            if (opts.pop_all) {
                currentLevel = 0;
            } else if (opts.item_key !== undefined) {
                currentLevel = itemToLevel[opts.item_key] ?? currentLevel;
            }

            const items = itemsByLevel[currentLevel] ?? [];
            cb(false, {
                action: 'list',
                list: {
                    level: currentLevel,
                    count: items.length,
                }
            });
        },
        load(opts: RoonBrowseLoadOptions, cb: (error: string | false, body: any) => void) {
            if (failFirstLoad && loadCalls === 0) {
                loadCalls++;
                cb('NetworkError', {items: [], list: {level: 0, count: 0}});
                return;
            }

            loadCalls++;
            const level = opts.level ?? currentLevel;
            const items = itemsByLevel[level] ?? [];
            cb(false, {
                items,
                list: {
                    level,
                    count: items.length,
                },
                offset: 0,
            });
        }
    };
};

describe('Roon Source', function () {
    it('parses zone allow/block filters and history options', async function () {
        const source = await createSource({
            host: '127.0.0.1',
            port: 9330,
            zoneNamesAllow: ['Office', 'Living Room'],
            zoneNamesBlock: ['Bedroom'],
            historyBrowsePath: ['My Stuff', 'History'],
            historyCheckInterval: 45,
        });

        expect(source.zoneNamesAllow).to.eql(['office', 'living room']);
        expect(source.zoneNamesBlock).to.eql(['bedroom']);
        expect(source.historyBrowsePath).to.eql(['My Stuff', 'History']);
        expect(source.historyCheckInterval).to.eq(45);

        await source.destroy();
    });

    it('requires host and port to be defined together for direct mode', async function () {
        const source = new RoonApiSource('Test', {
            data: {
                host: '127.0.0.1'
            },
            options: {}
        }, { localUrl: new URL('http://test'), configDir: 'test', logger: loggerTest, version: 'test' }, new EventEmitter());

        let caught: any;
        try {
            await source.buildInitData();
        } catch (e) {
            caught = e;
        }

        expect(caught).to.be.instanceOf(Error);
        expect(caught.message).to.eq('Building required data for initialization failed');
        expect(caught.cause?.message).to.eq(`'host' and 'port' must either both be defined or both be omitted for discovery mode`);
        await source.destroy();
    });

    it('maps a valid zone to player state data', async function () {
        const source = await createSource({});
        const state = source.zoneToPlayerState(validZone);

        expect(state).to.not.be.undefined;
        expect(state?.platformId).to.eql(['zone-1', 'SingleUser']);
        expect(state?.status).to.eq('playing');
        expect(state?.position).to.eq(42);
        expect(state?.play?.data.track).to.eq('Track Name');
        expect(state?.play?.data.album).to.eq('Album Name');
        expect(state?.play?.data.artists).to.eql(['Artist One', 'Artist Two']);
        expect(state?.play?.meta.trackId).to.eq('track-1');
        expect(state?.play?.meta.deviceId).to.eq('zone-1');

        await source.destroy();
    });

    it('parses a history item into a completed play', async function () {
        const source = await createSource({});
        const entry = (source as any).historyItemToEntry(createHistoryItem());

        expect(entry).to.not.be.undefined;
        expect(entry.play?.data.track).to.eq('Track Name');
        expect(entry.play?.data.album).to.eq('Album Name');
        expect(entry.play?.data.artists).to.eql(['Artist One', 'Artist Two']);
        expect(entry.play?.meta.parsedFrom).to.eq('history');
        expect(entry.play?.meta.trackId).to.eq('track-1');
        expect(entry.play?.meta.deviceId).to.eq('history');
        expect(entry.play?.data.playDateCompleted?.toISOString()).to.eq('2026-03-06T17:00:00.000Z');

        await source.destroy();
    });

    it('drops incomplete now playing metadata without creating a play', async function () {
        const source = await createSource({});
        const state = source.zoneToPlayerState({
            ...validZone,
            now_playing: {
                three_line: {
                    line1: 'Live Radio',
                }
            }
        });

        expect(state).to.be.undefined;

        await source.destroy();
    });

    it('drops zones with unknown transport state', async function () {
        const source = await createSource({});
        const state = source.zoneToPlayerState({
            zone_id: 'zone-unknown',
            display_name: 'Some Source',
            outputs: [{output_id: 'out-unknown', zone_id: 'zone-unknown', display_name: 'Some Source'}],
        });

        expect(state).to.be.undefined;

        await source.destroy();
    });

    it('drops stopped zones that are not already tracked players', async function () {
        const source = await createSource({});
        const state = source.zoneToPlayerState({
            zone_id: 'zone-stopped',
            display_name: 'Kitchen',
            state: 'stopped',
            outputs: [{output_id: 'out-stopped', zone_id: 'zone-stopped', display_name: 'Kitchen'}],
        });

        expect(state).to.be.undefined;

        await source.destroy();
    });

    it('filters zone names case-insensitively', async function () {
        const source = await createSource({
            zoneNamesAllow: ['office'],
            zoneNamesBlock: ['bedroom']
        });

        expect(source.isZoneValid(validZone)).to.eq(true);
        expect(source.isZoneValid({...validZone, display_name: 'Bedroom'})).to.not.eq(true);

        await source.destroy();
    });

    it('returns history plays for backlog', async function () {
        const source = await createSource({});
        (source as any).roon = {
            isPaired: () => true,
            getZones: () => [],
            getHistoryItems: async () => [createHistoryItem()],
        };

        const plays = await (source as any).getBackloggedPlays({limit: 20});

        expect(plays).to.have.length(1);
        expect(plays[0].meta.parsedFrom).to.eq('history');
        expect(source.historyReference).to.have.length(1);

        await source.destroy();
    });

    it('suppresses a matching history entry when the zone play was already discovered', async function () {
        const source = await createSource({});
        const existingZonePlay = RoonApiSource.formatPlayObj({
            ...validZone,
            now_playing: {
                ...validZone.now_playing,
                seek_position: 0,
            }
        });
        existingZonePlay.data.playDate = dayjs('2026-03-06T17:00:00Z');
        (source as any).addPlayToDiscovered(existingZonePlay);

        const oldHistoryItem = createHistoryItem({
            title: 'Older Track',
            subtitle: 'Older Artist • Older Album • 2026-03-06T16:50:00Z',
            item_key: 'old-track',
        });
        const oldEntry = (source as any).historyItemToEntry(oldHistoryItem);
        source.historyReference = [oldEntry.entryId];
        source.lastHistoryCheckAt = dayjs().subtract(60, 'second');

        (source as any).roon = {
            isPaired: () => true,
            getZones: () => [],
            getHistoryItems: async () => [
                createHistoryItem({
                    subtitle: 'Artist One & Artist Two • Album Name • 2026-03-06T17:05:00Z',
                }),
                oldHistoryItem,
            ],
        };

        const plays = await source.getRecentlyPlayed();
        expect(plays).to.have.length(0);

        await source.destroy();
    });

    it('resets inconsistent history responses without returning plays', async function () {
        const source = await createSource({});
        const priorOne = (source as any).historyItemToEntry(createHistoryItem({
            title: 'One',
            subtitle: 'Artist • Album • 2026-03-06T17:00:00Z',
            item_key: 'one',
        }));
        const priorTwo = (source as any).historyItemToEntry(createHistoryItem({
            title: 'Two',
            subtitle: 'Artist • Album • 2026-03-06T16:55:00Z',
            item_key: 'two',
        }));
        source.historyReference = [priorOne.entryId, priorTwo.entryId];
        source.lastHistoryCheckAt = dayjs().subtract(60, 'second');

        (source as any).roon = {
            isPaired: () => true,
            getZones: () => [],
            getHistoryItems: async () => [
                createHistoryItem({
                    title: 'Newest',
                    subtitle: 'Artist • Album • 2026-03-06T17:10:00Z',
                    item_key: 'newest',
                }),
                createHistoryItem({
                    title: 'One',
                    subtitle: 'Artist • Album • 2026-03-06T17:00:00Z',
                    item_key: 'one',
                }),
                createHistoryItem({
                    title: 'Wrong Tail',
                    subtitle: 'Artist • Album • 2026-03-06T16:40:00Z',
                    item_key: 'wrong-tail',
                }),
            ],
        };

        const plays = await source.getRecentlyPlayed();
        expect(plays).to.have.length(0);
        expect(source.historyReference).to.have.length(3);

        await source.destroy();
    });

    it('returns history-backed upstream recently played', async function () {
        const source = await createSource({});
        (source as any).roon = {
            isPaired: () => true,
            getZones: () => [],
            getHistoryItems: async () => [createHistoryItem()],
        };

        const plays = await source.getUpstreamRecentlyPlayed({limit: 20});
        expect(plays).to.have.length(1);
        expect(plays[0].meta.parsedFrom).to.eq('history');

        await source.destroy();
    });
});

describe('Roon Adapter', function () {
    let reset: any;

    afterEach(async function () {
        if (reset !== undefined) {
            await reset();
            reset = undefined;
        }
    });

    it('stores persisted state in the provided credentials path only', async function () {
        reset = await withLocalTmpDir({unsafeCleanup: true});
        const statePath = path.resolve(process.cwd(), 'currentCreds-roon-Test.json');
        const adapter = new RoonApiAdapter({
            configDir: process.cwd(),
            statePath,
            displayName: 'Multi-Scrobbler',
            version: 'test',
            logger: loggerTest,
        });

        adapter.setPersistedState({
            paired_core_id: 'core-1',
            tokens: {
                'core-1': 'token-1'
            }
        });

        const stored = adapter.getPersistedState();
        expect(stored.paired_core_id).to.eq('core-1');
        expect(stored.tokens?.['core-1']).to.eq('token-1');
        await expect(fs.access(statePath)).to.eventually.be.fulfilled;
        await expect(fs.access(path.resolve(process.cwd(), 'config.json'))).to.eventually.be.rejected;
    });

    it('resolves the default history browse path from the browse root', async function () {
        const adapter = new RoonApiAdapter({
            configDir: process.cwd(),
            statePath: path.resolve(process.cwd(), 'currentCreds-roon-Test.json'),
            displayName: 'Multi-Scrobbler',
            version: 'test',
            logger: loggerTest,
        });

        const historyItems = [createHistoryItem()];
        (adapter as any).pairedCore = {
            core_id: 'core-1',
            services: {
                RoonApiBrowse: createBrowseService({
                    0: [{title: 'My Stuff', item_key: 'my-stuff'}],
                    1: [{title: 'History', item_key: 'history'}],
                    2: historyItems,
                }, {
                    'my-stuff': 1,
                    'history': 2,
                }),
            }
        };

        const items = await adapter.getHistoryItems(['My Stuff', 'History']);
        expect(items).to.have.length(1);
        expect(items[0].title).to.eq('Track Name');
    });

    it('honors a history browse path override', async function () {
        const adapter = new RoonApiAdapter({
            configDir: process.cwd(),
            statePath: path.resolve(process.cwd(), 'currentCreds-roon-Test.json'),
            displayName: 'Multi-Scrobbler',
            version: 'test',
            logger: loggerTest,
        });

        const historyItems = [createHistoryItem()];
        (adapter as any).pairedCore = {
            core_id: 'core-1',
            services: {
                RoonApiBrowse: createBrowseService({
                    0: [{title: 'Library', item_key: 'library'}],
                    1: [{title: 'Listen History', item_key: 'listen-history'}],
                    2: historyItems,
                }, {
                    'library': 1,
                    'listen-history': 2,
                }),
            }
        };

        const items = await adapter.getHistoryItems(['Library', 'Listen History']);
        expect(items).to.have.length(1);
        expect(items[0].title).to.eq('Track Name');
    });

    it('re-resolves the history browse path after a stale load failure', async function () {
        const adapter = new RoonApiAdapter({
            configDir: process.cwd(),
            statePath: path.resolve(process.cwd(), 'currentCreds-roon-Test.json'),
            displayName: 'Multi-Scrobbler',
            version: 'test',
            logger: loggerTest,
        });

        const historyItems = [createHistoryItem()];
        (adapter as any).pairedCore = {
            core_id: 'core-1',
            services: {
                RoonApiBrowse: createBrowseService({
                    0: [{title: 'My Stuff', item_key: 'my-stuff'}],
                    1: [{title: 'History', item_key: 'history'}],
                    2: historyItems,
                }, {
                    'my-stuff': 1,
                    'history': 2,
                }, true),
            }
        };

        const items = await adapter.getHistoryItems(['My Stuff', 'History']);
        expect(items).to.have.length(1);
        expect(items[0].title).to.eq('Track Name');
    });
});

describe('Roon Source Construction', function () {
    let reset: any;

    afterEach(async function () {
        if (reset !== undefined) {
            await reset();
            reset = undefined;
        }
    });

    it('builds from aio config', async function () {
        reset = await withLocalTmpDir({unsafeCleanup: true});
        await fs.writeFile(path.resolve(process.cwd(), 'config.json'), JSON.stringify({
            sources: [
                {
                    type: 'roon',
                    name: 'MyRoon',
                    data: {
                        host: '127.0.0.1',
                        port: 9330,
                        historyScrobbling: true,
                        historyCheckInterval: 30,
                    }
                }
            ]
        }, null, 2));

        const emitter = new EventEmitter();
        const sources = new ScrobbleSources(emitter, {
            localUrl: new URL('http://example.com'),
            configDir: process.cwd(),
            version: 'test'
        }, loggerTest);

        await sources.buildSourcesFromConfig();
        expect(sources.sources).length(1);
        expect(sources.sources[0].type).to.eq('roon');

        for (const source of sources.sources) {
            await source.destroy();
        }
    });
});
