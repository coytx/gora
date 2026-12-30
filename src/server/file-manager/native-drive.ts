/** The drive's reads behind the switch `files`; everything else of the file manager stays as it is. */
import type { DriveReads } from "../shared-files-switch"
import type { FileManager } from "./core"

export function withNativeDrive(files: FileManager, drive: DriveReads, hidden: () => ReadonlySet<string>): FileManager {
  return {
    ...files,
    list: (input) => drive.read("list", input, () => files.list(input), hidden()),
    stat: (path) => drive.read("stat", { path }, () => files.stat(path), hidden()),
    readText: (input) => drive.read("readText", input, () => files.readText(input), hidden()),
    readNote: (path) => drive.read("readNote", { path }, () => files.readNote(path), hidden()),
    search: (input) => drive.read("search", input, () => files.search(input), hidden()),
  }
}
