import chai, { expect } from "chai";
import asPromised from "chai-as-promised";
import { loggerTest } from "@foxxmd/logging";
import EventEmitter from "events";
import { promises as fs } from "node:fs";
import path from "path";
import { afterEach, describe, it } from "mocha";
import withLocalTmpDir from "with-local-tmp-dir";
import ScrobbleSources from "../../sources/ScrobbleSources.js";
import RoonApiSource from "../../sources/RoonApiSource.js";
import { RoonSourceData } from "../../common/infrastructure/config/source/roon.js";
import { RoonApiAdapter } from "../../common/vendor/roon/RoonApiAdapter.js";
import { RoonZone } from "../../common/vendor/roon/interfaces.js";

chai.use(asPromised);

const createSource = async (data: RoonSourceData) => {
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

describe('Roon Source', function () {
    it('parses zone allow and block filters as lowercase arrays', async function () {
        const source = await createSource({
            host: '127.0.0.1',
            port: 9100,
            zoneNamesAllow: ['Office', 'Living Room'],
            zoneNamesBlock: ['Bedroom'],
        });

        expect(source.zoneNamesAllow).to.eql(['office', 'living room']);
        expect(source.zoneNamesBlock).to.eql(['bedroom']);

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
                        port: 9100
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
