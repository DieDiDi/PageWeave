import Foundation
import MdAICore

enum NotesDropDestination: Equatable, Sendable {
    case category(UUID?)
    case before(UUID?, in: UUID?)

    var parentID: UUID? {
        switch self {
        case .category(let parent), .before(_, in: let parent): parent
        }
    }
}

struct NotesDropPlan {
    let categories: [NoteCategory]
    let files: Set<UUID>

    init?(selection: NotesSelection, categoryOrder: [UUID], destination: NotesDropDestination,
          categoriesByID: [UUID: NoteCategory], filesByID: [UUID: NoteItem], siblings: [UUID]) {
        guard !selection.isEmpty, categoryOrder.count == selection.categories.count,
              Set(categoryOrder) == selection.categories else { return nil }
        let target = destination.parentID
        if let target, categoriesByID[target] == nil { return nil }

        func hasSelectedAncestor(_ start: UUID?) -> Bool? {
            var current = start
            var visited: Set<UUID> = []
            var selected = false
            while let id = current {
                guard visited.insert(id).inserted, let category = categoriesByID[id] else { return nil }
                selected = selected || selection.categories.contains(id)
                current = category.parentID
            }
            return selected
        }

        // The outermost selected categories carry their entire subtrees with them.
        if !selection.categories.isEmpty, hasSelectedAncestor(target) != false { return nil }
        var roots: [NoteCategory] = []
        for id in categoryOrder {
            guard let category = categoriesByID[id], let covered = hasSelectedAncestor(category.parentID) else { return nil }
            if !covered { roots.append(category) }
        }

        switch destination {
        case .category:
            let moving = roots.filter { $0.parentID != target }
            if !moving.isEmpty {
                var names = Set(siblings.compactMap { categoriesByID[$0]?.name.precomposedStringWithCanonicalMapping })
                for category in moving where !names.insert(category.name.precomposedStringWithCanonicalMapping).inserted {
                    return nil
                }
            }

            var movingFiles: Set<UUID> = []
            for id in selection.files {
                guard let file = filesByID[id] else { return nil }
                guard file.categoryID != target else { continue }
                if !selection.categories.isEmpty {
                    guard let covered = hasSelectedAncestor(file.categoryID) else { return nil }
                    if covered { continue }
                }
                movingFiles.insert(id)
            }
            guard !moving.isEmpty || !movingFiles.isEmpty else { return nil }
            categories = moving
            files = movingFiles

        case .before(let siblingID, in: _):
            guard selection.files.isEmpty, !roots.isEmpty, roots.allSatisfy({ $0.parentID == target }) else { return nil }
            let movedIDs = Set(roots.map(\.id))
            var reordered = siblings.filter { !movedIDs.contains($0) }
            let insertion: Int
            if let siblingID {
                guard let index = reordered.firstIndex(of: siblingID) else { return nil }
                insertion = index
            } else {
                insertion = reordered.endIndex
            }
            reordered.insert(contentsOf: roots.map(\.id), at: insertion)
            guard reordered != siblings else { return nil }
            categories = reordered.enumerated().compactMap { position, id in
                guard var category = categoriesByID[id], category.sortOrder != position else { return nil }
                category.sortOrder = position
                return category
            }
            files = []
        }
    }
}
