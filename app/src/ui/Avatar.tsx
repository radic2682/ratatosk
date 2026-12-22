import { useEffect } from "react";
import { avatarColor } from "../core/graph";
import { initials } from "../core/text";
import { avatars, useAvatarVersion } from "./avatars";
import { cx } from "./util";

/**
 * Author avatar: the profile photo when the setting is on and one exists, else initials on a
 * colour disk. `fetch` asks for the photo (detail header); list rows only show what the graph
 * already asked for, so scrolling never starts extra requests. The disk's colour comes from the
 * name, which every list has (file history carries no email).
 */
export function Avatar({ name, email, size, fetch = false }: { name: string; email?: string | null; size?: "xs" | "lg"; fetch?: boolean }) {
  useAvatarVersion();
  useEffect(() => {
    if (fetch && email) avatars.want([email]);
  }, [fetch, email]);
  const entry = avatars.get(email);
  const photo = entry?.state === "ok" ? entry.url : null;
  return (
    <span className={cx("av", size, photo && "photo")} style={photo ? undefined : { background: avatarColor(name) }}>
      {photo ? <img src={photo} alt="" crossOrigin="anonymous" referrerPolicy="no-referrer" draggable={false} /> : initials(name)}
    </span>
  );
}
