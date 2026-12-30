/** The TypeScript layouts, as `runLayoutJob` takes them. */
import { layoutGrid } from "./grid"
import { layoutStructure } from "./layout"
import type { LayoutEngines } from "./layout-job"

export const TS_LAYOUTS: LayoutEngines = { layoutStructure, layoutGrid }
