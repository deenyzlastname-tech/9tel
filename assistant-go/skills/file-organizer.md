---
name: file-organizer
description: when the user wants to find, clean up, organize, back up, rename or free space from files and folders on the phone
---
1. storage_locations to see what is shared. If none fits, storage_request_access.
2. storage_scan the location first: tell the user what takes space (by type, largest files, possible duplicates).
3. Propose a plan in plain words (what moves where, what is deleted) before changing anything. Group by clear rules (type, date, project).
4. Use storage_mkdir, storage_move and storage_copy to organize. Prefer moving doubtful files to a "Review" folder over deleting them. Only delete files the user agreed to delete.
5. Finish with a short report: what was moved or deleted, how much space was freed, and anything that failed.
