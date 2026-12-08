//
//  CharacterModels.swift
//  EmberAndAsh
//
//  Created by Work on 12/8/26.
//
import Foundation

enum CharacterGender: String, CaseIterable, Codable, Identifiable, Hashable {
     case male
     case female
     case other
    
    var id: String {
        rawValue
    }
    
    var title: String {
        rawValue.capitalized
    }
    
    var fallbackNames: [String] {
        switch self {
            
        case .male:
            return ["Cael", "Eamon", "Gil", "Iver", "Orrin", "Rafe", "Tam", "Vik", "Corin", "Hale"]
        case .female:
            return ["Alda", "Bryn", "Dara", "Faye", "Hana", "Lena", "Nell", "Sela", "Wren", "Isolde"]
        case .other:
            return ["Ash", "Bryn", "Jem", "Kit", "Wren", "Sorrel", "Rowan", "Quill", "Lark", "Marlow"]
        }
    }
}

struct CharacterBackground: Codable, Identifiable, Equatable {
    
    let id: String
    let label: String
    let description: String
    
    let minAge: Int?
    let maxAge: Int?
    let genderReq: CharacterGender?
    
    func isEligible(age: Int,gender: CharacterGender) -> Bool {
        
        if let minAge, age < minAge {
            return false
        }
        if let maxAge, age > maxAge {
            return false
        }
        if let genderReq, genderReq != gender {
            return false
        }
        
        return true
    }
}

enum BackgroundCatalogError: LocalizedError {
    case missingResource
    case emptyCatalog
    case duplicateIdentifiers
    
    var errorDescription: String? {
        switch self {
            
        case .missingResource:
            return "Background Catalog not found"
        case .emptyCatalog:
            return "Background Catalog is empty"
        case .duplicateIdentifiers:
            return "Duplicate Background ID's Found"
        }
    }
}

enum BackgroundCatalog {
    static func load(from bundle: Bundle = .main)throws -> [CharacterBackground] {
        
        guard let url = bundle.url(forResource: "BackgroundCatalog", withExtension: "json") else {
            throw BackgroundCatalogError.missingResource
        }
        
        let data = try Data(contentsOf: url)
        
        let backgrounds = try JSONDecoder().decode([CharacterBackground].self, from: data)
        
        guard !backgrounds.isEmpty else {
            throw BackgroundCatalogError.emptyCatalog
        }
        
        guard Set(backgrounds.map{$0.id}).count == backgrounds.count else {
            throw BackgroundCatalogError.duplicateIdentifiers
        }
        
        return backgrounds
    }
    static func eligible(from backgrounds: [CharacterBackground], age: Int, gender: CharacterGender) -> [CharacterBackground] {
        
        guard (10...90).contains(age) else {return []}
        
        return backgrounds.filter {
            $0.isEligible(age: age, gender: gender)
        }
        
    }
    
}
