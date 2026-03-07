export type RoonZoneTransportState = 'playing' | 'paused' | 'loading' | 'stopped' | string;

export interface RoonLineData {
    line1?: string
    line2?: string
    line3?: string
}

export interface RoonNowPlaying {
    seek_position?: number
    length?: number
    image_key?: string
    one_line?: RoonLineData
    two_line?: RoonLineData
    three_line?: RoonLineData
    item_key?: string
    queue_item_id?: string | number
    [key: string]: any
}

export interface RoonOutput {
    output_id: string
    zone_id: string
    display_name?: string
    state?: RoonZoneTransportState
    [key: string]: any
}

export interface RoonZone {
    zone_id: string
    display_name?: string
    outputs?: RoonOutput[]
    state?: RoonZoneTransportState
    seek_position?: number
    now_playing?: RoonNowPlaying
    queue_time_remaining?: number
    [key: string]: any
}

export interface RoonPersistedState {
    paired_core_id?: string
    tokens?: Record<string, string>
    [key: string]: any
}

export interface RoonTransportService {
    _zones?: Record<string, RoonZone>
    subscribe_zones(cb: (response: string, msg: any) => void): any
}

export interface RoonCore {
    core_id: string
    display_name?: string
    display_version?: string
    services: {
        RoonApiTransport?: RoonTransportService
        [key: string]: any
    }
    [key: string]: any
}
