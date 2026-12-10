/**
 * Every icon of the Spaces screen, by what it does. One function, one icon, everywhere on the screen; no icon stands
 * for two functions (spaces-icons.test.ts). A space's own mark is content, picked by the owner (shared/space-icons).
 */
import { GoraAvatar } from "../../components/ui/snake"
import {
  Archive, ArrowLeft, ArrowUpRight, AtSign, Box, BoxPlus, CalendarDays, CircleOff, CircleX, Download, FileText, Files, Folder, FolderInput, FolderOpen,
  FolderPlus, History, MessageCircle, LayoutGrid, ListTree, ListX, MessageSquarePlus, MessagesSquare, MoreHorizontal, Paperclip, Pencil, PanelRight, Pin, Plus, Search,
  Settings2, Square, ReplaceText, PanelTopTabs, Star, Trash2, Undo2, Video, X,
} from "../../icons/gora"

export const SpacesIcon = {
  overview: LayoutGrid, favorites: Star, recent: History, create: Plus, newSpace: BoxPlus, openSpace: ArrowUpRight, defaultSpace: Box,
  spaceSettings: Settings2, folder: Folder, folderOpen: FolderOpen, newFolder: FolderPlus, page: FileText, dailyEntry: CalendarDays,
  videoDiary: Video, closeAllTabs: ListX, closeOtherTabs: CircleOff, outline: ListTree, dockToggle: PanelRight, dockBack: ArrowLeft,
  newChat: MessageSquarePlus, chatList: MessagesSquare, assistant: GoraAvatar, stop: Square, rename: Pencil, archive: Archive, restore: Undo2,
  trash: Trash2, deleteForever: CircleX, mention: AtSign, homePages: Files, homeSources: Paperclip, menu: MoreHorizontal, close: X,
  comments: MessageCircle, search: Search, findReplace: ReplaceText, openTabs: PanelTopTabs, move: FolderInput, pin: Pin, export: Download,
} as const
export type SpacesIconKey = keyof typeof SpacesIcon
