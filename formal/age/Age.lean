-- Faithful core-Lean port of `computeAgeFromBirthDate`
-- (packages/cf-shared/src/preferences.ts:47-82), with explicit `today`.
-- No Mathlib; Lean 4.34.0 core only.
--
-- TS behaviour mirrored:
--  * Two string formats (ISO YYYY-MM-DD, DD.MM.YYYY) parse to the same
--    (year, month, day); only validation + age arithmetic matter here.
--  * Calendar validity: TS builds `new Date(y, m-1, d)` and rejects when
--    JS normalises overflow (Feb 30 -> Mar 2) so fields differ. That is
--    exactly `Valid` below (incl. leap-year Feb 29).
--  * Age: `age = today.y - birth.y`, minus 1 iff today is before this
--    year's birthday, i.e. `today.m < birth.m` or same month and
--    `today.d < birth.d` (TS lines 65-69). Hence a Feb 29 birthday
--    increments on Mar 1 in non-leap years (Feb 28: 28 < 29).
--  * Gate: result is defined iff valid and 12 <= age <= 80 (both
--    formats; the DD.MM path checks the gate inside parseBirthDate).
-- Divergences (documented, not hidden):
--  * `today` is explicit and assumed a real calendar date coming from
--    the system clock in TS; theorems use only field order on `today`.
--  * TS `new Date(y,...)` maps years 0-99 to 1900+y, rejecting them;
--    the port is proleptic Gregorian for all Nat years. Real gated
--    births (age 12..80) have years far from 0-99 anyway.

structure Date where
  y : Nat
  m : Nat
  d : Nat
deriving DecidableEq, Repr

/-- Gregorian leap year as a proposition. -/
def Leap (y : Nat) : Prop :=
  y % 400 = 0 ∨ (y % 4 = 0 ∧ y % 100 ≠ 0)

instance (y : Nat) : Decidable (Leap y) := by
  unfold Leap
  infer_instance

/-- Gregorian leap year as a boolean (mirror of JS `Date` normalisation). -/
def leapB (y : Nat) : Bool :=
  y % 4 == 0 && (y % 100 != 0 || y % 400 == 0)

theorem leapB_eq_true_iff (y : Nat) : leapB y = true ↔ Leap y := by
  unfold leapB Leap
  simp only [Bool.and_eq_true, Bool.or_eq_true, beq_iff_eq, bne_iff_ne]
  constructor
  · rintro ⟨h4, h | h400⟩
    · exact Or.inr ⟨h4, h⟩
    · exact Or.inl h400
  · rintro (h | ⟨h4, h100⟩)
    · exact ⟨by omega, Or.inr h⟩
    · exact ⟨h4, Or.inl h100⟩

def daysInMonth (y m : Nat) : Nat :=
  if m = 2 then (if leapB y then 29 else 28)
  else if m = 4 ∨ m = 6 ∨ m = 9 ∨ m = 11 then 30
  else 31

/-- Calendar validity: exactly what the JS round-trip check accepts. -/
def Valid (dt : Date) : Prop :=
  1 ≤ dt.m ∧ dt.m ≤ 12 ∧ 1 ≤ dt.d ∧ dt.d ≤ daysInMonth dt.y dt.m

instance (dt : Date) : Decidable (Valid dt) := by
  unfold Valid
  infer_instance

/-- Today is before this year's birthday (TS: `m < 0 || (m = 0 && day < bd)`). -/
def BeforeBirthday (birth today : Date) : Prop :=
  today.m < birth.m ∨ (today.m = birth.m ∧ today.d < birth.d)

instance (birth today : Date) : Decidable (BeforeBirthday birth today) := by
  unfold BeforeBirthday
  infer_instance

/-- Lexicographic order on (y, m, d). -/
def DateLE (a b : Date) : Prop :=
  a.y < b.y ∨ (a.y = b.y ∧ (a.m < b.m ∨ (a.m = b.m ∧ a.d ≤ b.d)))

instance (a b : Date) : Decidable (DateLE a b) := by
  unfold DateLE
  infer_instance

/-- Raw (ungated) age, mirroring TS lines 65-69. Years cast to Int so
    future birth dates give negative ages rather than Nat wraparound. -/
def rawAge (birth today : Date) : Int :=
  (today.y : Int) - (birth.y : Int) - (if BeforeBirthday birth today then 1 else 0)

/-- Gated age: `some a` iff birth is a real calendar date and 12 <= a <= 80. -/
def computeAge (birth today : Date) : Option Int :=
  if Valid birth ∧ 12 ≤ rawAge birth today ∧ rawAge birth today ≤ 80 then
    some (rawAge birth today)
  else
    none

-- (a) Feb 29 validity is exactly leapness -----------------------------------

theorem daysInMonth_feb (y : Nat) :
    daysInMonth y 2 = (if leapB y then 29 else 28) := by
  unfold daysInMonth
  simp

theorem valid_feb29_iff (y : Nat) : Valid ⟨y, 2, 29⟩ ↔ Leap y := by
  constructor
  · intro h
    have h29 : 29 ≤ daysInMonth y 2 := h.2.2.2
    rw [daysInMonth_feb] at h29
    by_cases hl : leapB y = true
    · rw [ite_eq_left hl] at h29
      exact (leapB_eq_true_iff y).mp hl
    · rw [ite_eq_right (by simp [hl])] at h29
      omega
  · intro hl
    have hlB : leapB y = true := (leapB_eq_true_iff y).mpr hl
    refine ⟨by show (1 : Nat) ≤ 2; omega, by show (2 : Nat) ≤ 12; omega,
      by show (1 : Nat) ≤ 29; omega, ?_⟩
    show 29 ≤ daysInMonth y 2
    rw [daysInMonth_feb, ite_eq_left hlB]
    omega

theorem valid_feb28 (y : Nat) : Valid ⟨y, 2, 28⟩ := by
  refine ⟨by show (1 : Nat) ≤ 2; omega, by show (2 : Nat) ≤ 12; omega,
    by show (1 : Nat) ≤ 28; omega, ?_⟩
  show 28 ≤ daysInMonth y 2
  rw [daysInMonth_feb]
  split <;> omega

theorem valid_feb30 (y : Nat) : ¬ Valid ⟨y, 2, 30⟩ := by
  intro h
  have h30 : 30 ≤ daysInMonth y 2 := h.2.2.2
  rw [daysInMonth_feb] at h30
  split at h30 <;> omega

example : Valid ⟨2000, 2, 29⟩ := (valid_feb29_iff 2000).mpr (Or.inl (by decide))
example : Valid ⟨2024, 2, 29⟩ :=
  (valid_feb29_iff 2024).mpr (Or.inr ⟨by decide, by decide⟩)
example : ¬ Valid ⟨1900, 2, 29⟩ := by
  rw [valid_feb29_iff]
  unfold Leap
  decide
example : ¬ Valid ⟨2023, 2, 29⟩ := by
  rw [valid_feb29_iff]
  unfold Leap
  decide

-- rawAge characterisation -----------------------------------------------------

theorem rawAge_of_before {birth today : Date} (h : BeforeBirthday birth today) :
    rawAge birth today = (today.y : Int) - (birth.y : Int) - 1 := by
  unfold rawAge
  rw [ite_eq_left h]

theorem rawAge_of_not_before {birth today : Date} (h : ¬ BeforeBirthday birth today) :
    rawAge birth today = (today.y : Int) - (birth.y : Int) := by
  unfold rawAge
  rw [ite_eq_right h]
  omega

theorem rawAge_le_yearDiff (birth today : Date) :
    rawAge birth today ≤ (today.y : Int) - (birth.y : Int) := by
  unfold rawAge
  split <;> omega

theorem yearDiff_sub_one_le_rawAge (birth today : Date) :
    (today.y : Int) - (birth.y : Int) - 1 ≤ rawAge birth today := by
  unfold rawAge
  split <;> omega

-- (c) increments exactly on the birthday --------------------------------------

theorem not_before_of_birthday {birth today : Date}
    (hm : today.m = birth.m) (hd : today.d = birth.d) :
    ¬ BeforeBirthday birth today := by
  unfold BeforeBirthday
  omega

theorem before_of_month_lt {birth today : Date} (hm : today.m < birth.m) :
    BeforeBirthday birth today := Or.inl hm

theorem not_before_of_month_gt {birth today : Date} (hm : birth.m < today.m) :
    ¬ BeforeBirthday birth today := by
  unfold BeforeBirthday
  omega

/-- On the birthday itself the year difference stands unreduced... -/
theorem rawAge_on_birthday {birth : Date} {Y : Nat} :
    rawAge birth ⟨Y, birth.m, birth.d⟩ = (Y : Int) - (birth.y : Int) :=
  rawAge_of_not_before (not_before_of_birthday rfl rfl)

/-- ...and the day before (same month, birth.d > 1) it is one less, so
    the increment between those two days is exactly 1. -/
theorem rawAge_day_before_birthday {birth : Date} {Y : Nat} (hd : 1 < birth.d) :
    rawAge birth ⟨Y, birth.m, birth.d - 1⟩ = (Y : Int) - (birth.y : Int) - 1 := by
  apply rawAge_of_before
  exact Or.inr ⟨rfl, by show birth.d - 1 < birth.d; omega⟩

theorem birthday_increment {birth : Date} {Y : Nat} (hd : 1 < birth.d) :
    rawAge birth ⟨Y, birth.m, birth.d⟩ =
      rawAge birth ⟨Y, birth.m, birth.d - 1⟩ + 1 := by
  rw [rawAge_on_birthday, rawAge_day_before_birthday hd]
  omega

/-- Feb 29 births in TS: still "before" on Feb 28, incremented by Mar 1. -/
theorem feb29_before_on_feb28 {Y : Nat} :
    BeforeBirthday ⟨2000, 2, 29⟩ ⟨Y, 2, 28⟩ :=
  Or.inr ⟨rfl, by show (28 : Nat) < 29; omega⟩

theorem feb29_not_before_on_mar1 {Y : Nat} :
    ¬ BeforeBirthday ⟨2000, 2, 29⟩ ⟨Y, 3, 1⟩ :=
  not_before_of_month_gt (by show (2 : Nat) < 3; omega)

-- (b) monotonicity in `today` --------------------------------------------------

theorem year_le_of_dateLE {a b : Date} (h : DateLE a b) : a.y ≤ b.y := by
  unfold DateLE at h
  omega

/-- Within one calendar year, "before the birthday" is antitone in today. -/
theorem before_implies_before_of_dateLE_same_year {birth t1 t2 : Date}
    (hy : t1.y = t2.y) (h : DateLE t1 t2) (hb : BeforeBirthday birth t2) :
    BeforeBirthday birth t1 := by
  unfold DateLE at h
  unfold BeforeBirthday at hb ⊢
  omega

theorem rawAge_mono {birth t1 t2 : Date} (h : DateLE t1 t2) :
    rawAge birth t1 ≤ rawAge birth t2 := by
  have hy : t1.y ≤ t2.y := year_le_of_dateLE h
  have hlt_or_eq : t1.y < t2.y ∨ t1.y = t2.y := by omega
  have hb1 := rawAge_le_yearDiff birth t1
  have hb2 := yearDiff_sub_one_le_rawAge birth t2
  rcases hlt_or_eq with hlt | heq
  · -- Later year: even with the -1, the year term dominates.
    omega
  · -- Same year: before-indicator is antitone, year term equal.
    by_cases hb : BeforeBirthday birth t2
    · have hb1' : BeforeBirthday birth t1 :=
        before_implies_before_of_dateLE_same_year heq h hb
      rw [rawAge_of_before hb1', rawAge_of_before hb, heq]
      omega
    · by_cases hb1' : BeforeBirthday birth t1
      · rw [rawAge_of_before hb1', rawAge_of_not_before hb, heq]
        omega
      · rw [rawAge_of_not_before hb1', rawAge_of_not_before hb, heq]
        omega

-- (d) gate characterisation ----------------------------------------------------

theorem computeAge_eq_some_iff {birth today : Date} {a : Int} :
    computeAge birth today = some a ↔
      Valid birth ∧ a = rawAge birth today ∧ 12 ≤ a ∧ a ≤ 80 := by
  unfold computeAge
  by_cases h : Valid birth ∧ 12 ≤ rawAge birth today ∧ rawAge birth today ≤ 80
  · rw [ite_eq_left h]
    constructor
    · intro hs
      have : a = rawAge birth today := by
        injection hs with hs'
        exact hs'.symm
      exact ⟨h.1, this, by omega, by omega⟩
    · rintro ⟨-, rfl, h12, h80⟩
      exact rfl
  · rw [ite_eq_right h]
    constructor
    · intro hs
      simp at hs
    · rintro ⟨hv, rfl, h12, h80⟩
      exact absurd ⟨hv, h12, h80⟩ h

theorem computeAge_defined_iff {birth today : Date} :
    (∃ a, computeAge birth today = some a) ↔
      Valid birth ∧ 12 ≤ rawAge birth today ∧ rawAge birth today ≤ 80 := by
  constructor
  · rintro ⟨a, ha⟩
    have := (computeAge_eq_some_iff).mp ha
    exact ⟨this.1, by omega, by omega⟩
  · rintro ⟨hv, h12, h80⟩
    exact ⟨rawAge birth today, (computeAge_eq_some_iff).mpr ⟨hv, rfl, h12, h80⟩⟩

/-- Gated monotonicity: whenever both dates pass the gate, the
    returned age does not decrease as `today` advances. -/
theorem computeAge_mono_of_defined {birth t1 t2 : Date} {a1 a2 : Int}
    (h : DateLE t1 t2)
    (h1 : computeAge birth t1 = some a1) (h2 : computeAge birth t2 = some a2) :
    a1 ≤ a2 := by
  have e1 : a1 = rawAge birth t1 := ((computeAge_eq_some_iff).mp h1).2.1
  have e2 : a2 = rawAge birth t2 := ((computeAge_eq_some_iff).mp h2).2.1
  rw [e1, e2]
  exact rawAge_mono h

-- Concrete checks mirroring the TS tests (preferences.test.ts) -----------------

example : computeAge ⟨2000, 2, 29⟩ ⟨2025, 2, 28⟩ = some 24 := by decide
example : computeAge ⟨2000, 2, 29⟩ ⟨2025, 3, 1⟩ = some 25 := by decide
example : computeAge ⟨2023, 2, 30⟩ ⟨2025, 3, 1⟩ = none := by decide
example : computeAge ⟨2013, 1, 1⟩ ⟨2025, 1, 1⟩ = some 12 := by decide
example : computeAge ⟨2013, 1, 2⟩ ⟨2025, 1, 1⟩ = none := by decide
example : computeAge ⟨1945, 1, 1⟩ ⟨2025, 1, 1⟩ = some 80 := by decide
example : computeAge ⟨1944, 1, 1⟩ ⟨2025, 1, 1⟩ = none := by decide
