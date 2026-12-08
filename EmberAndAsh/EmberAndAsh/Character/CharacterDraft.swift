//
//  CharacterDraft.swift
//  EmberAndAsh
//
//  Created by Work on 12/8/26.
//

import Foundation

struct CharacterDraft {
    
    var name: String = ""
    private(set) var age: Int = 25
    private(set) var gender: CharacterGender = .male
    private(set) var selectedBackgroundID: String?
    private let catalog: [CharacterBackground]
    
    init(catalog: [CharacterBackground]) {
        self.catalog = catalog
    }
    
    var availableBackgrounds: [CharacterBackground] {
        BackgroundCatalog.eligible(
            from: catalog,
            age: age,
            gender: gender
        )
    }
    
    var selectedBackground: CharacterBackground? {
        availableBackgrounds.first {
            $0.id == selectedBackgroundID
        }
    }
    
    var canContinue: Bool {
        (10...90).contains(age) && selectedBackground != nil
    }
    
    @discardableResult
    mutating func setAge(_ newAge: Int) -> Bool {
        guard (10...90).contains(newAge) else {
            return false
        }
        age = newAge
        
        validateBackground()
        
        return true
    }
    mutating func setGender(_ newGender: CharacterGender) {
        gender = newGender
        validateBackground()
    }
    
    @discardableResult
    mutating func selectBackground(_ id: String?) -> Bool {
        guard let id else {
            selectedBackgroundID = nil
            return true
        }
        guard availableBackgrounds.contains(
            where: { $0.id == id}
        ) else {
            return false
        }
        
        selectedBackgroundID = id
        
        return true
    }
    
    private mutating func validateBackground() {
        guard let id = selectedBackgroundID else {return}
        
        if !availableBackgrounds.contains(where: {$0.id == id}) {
            selectedBackgroundID = nil
        }
        
    }
    
    mutating func resolveName() {
        
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        
        if trimmed.isEmpty {
            name = gender.fallbackNames.randomElement() ?? "Ash"
        } else {
            name = trimmed
        }
    }
    
}
