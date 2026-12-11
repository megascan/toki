import { useEffect } from "react";
import { isLocalProfile, profileSeed, useProfiles } from "@/lib/profiles";

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke: inv } = await import("@tauri-apps/api/core");
  return inv<T>(cmd, args);
}

/**
 * Desktop window, always mounted: tells the server who uses this Toki, so an
 * unpaired phone can pick a profile and sign in as it (server.rs `claim`).
 */
export function ServerProfilesSync() {
  const profiles = useProfiles();
  useEffect(() => {
    const list = profiles.map((p) => ({
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      local: isLocalProfile(p),
      seed: profileSeed(p.id),
    }));
    void invoke("server_set_profiles", { profiles: list }).catch(() => undefined);
  }, [profiles]);
  return null;
}
