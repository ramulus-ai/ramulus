// Deferred Pet destination stylesheets: loaded on demand whenever any Pet sidebar/panel/view mounts.
// `pet-avatar.css` is colocated in `PetAvatar.tsx` so cold boots without a rendered Pet never parse it.
import "./pet-market.css";
import "./pet-panel.css";
import "./pet-shell.css";
import "./pet-stream.css";
import "./pet-workspace.css";
