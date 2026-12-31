import { createContext } from "react";

/** The adjacent conversation already has this session on screen. */
export const ComputerViewerSession = createContext<string | null>(null);
