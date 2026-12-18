use toki_core::player::{
    EmbeddedPlaySession, IpcArgs, IpcResult, ListingInfo, PlayArgs, PlaySession, PlayerProbe,
    ResolveArgs, ResolveResult, SearchArgs, SearchHit, SeasonsArgs,
};

#[tauri::command(async)]
pub fn player_probe(ani_cli_path: Option<String>) -> PlayerProbe {
    toki_core::player::player_probe(ani_cli_path)
}

#[tauri::command(async)]
pub fn player_resolve(args: ResolveArgs) -> Result<ResolveResult, String> {
    toki_core::player::player_resolve(args)
}

#[tauri::command(async)]
pub fn player_search(args: SearchArgs) -> Result<Vec<SearchHit>, String> {
    toki_core::player::player_search(args)
}

#[tauri::command(async)]
pub fn player_listing(args: SeasonsArgs) -> Result<ListingInfo, String> {
    toki_core::player::player_listing(args)
}

#[tauri::command(async)]
pub fn player_stop() -> Result<(), String> {
    toki_core::player::player_stop()
}

#[tauri::command(async)]
pub fn player_play(args: PlayArgs) -> Result<PlaySession, String> {
    toki_core::player::player_play(args)
}

#[tauri::command(async)]
pub fn player_play_embedded(args: PlayArgs) -> Result<EmbeddedPlaySession, String> {
    toki_core::player::player_play_embedded(args)
}

#[tauri::command(async)]
pub fn player_ipc(args: IpcArgs) -> Result<IpcResult, String> {
    toki_core::player::player_ipc(args)
}

#[tauri::command(async)]
pub fn player_session_active() -> bool {
    toki_core::player::player_session_active()
}
