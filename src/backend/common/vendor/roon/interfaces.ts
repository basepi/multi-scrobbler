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

export interface RoonBrowseList {
    title?: string
    subtitle?: string
    count?: number
    level?: number
    hint?: string | null
    [key: string]: any
}

export interface RoonBrowseItem {
    title?: string
    subtitle?: string
    hint?: string | null
    item_key?: string
    image_key?: string
    [key: string]: any
}

export interface RoonBrowseResult {
    action?: string
    list?: RoonBrowseList
    item?: RoonBrowseItem
    message?: string
    is_error?: boolean
    [key: string]: any
}

export interface RoonBrowseLoadResult {
    items?: RoonBrowseItem[]
    offset?: number
    list?: RoonBrowseList
    [key: string]: any
}

export interface RoonBrowseOptions {
    hierarchy: string
    multi_session_key?: string
    item_key?: string
    input?: string
    zone_or_output_id?: string
    pop_all?: boolean
    pop_levels?: number
    refresh_list?: boolean
    set_display_offset?: number
}

export interface RoonBrowseLoadOptions {
    hierarchy: string
    multi_session_key?: string
    set_display_offset?: number
    level?: number
    offset?: number
    count?: number
}

export interface RoonBrowseService {
    browse(opts: RoonBrowseOptions, cb: (error: string | false, body: RoonBrowseResult) => void): void
    load(opts: RoonBrowseLoadOptions, cb: (error: string | false, body: RoonBrowseLoadResult) => void): void
}

export interface RoonCore {
    core_id: string
    display_name?: string
    display_version?: string
    services: {
        RoonApiTransport?: RoonTransportService
        RoonApiBrowse?: RoonBrowseService
        [key: string]: any
    }
    [key: string]: any
}
