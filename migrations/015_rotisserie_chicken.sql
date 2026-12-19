-- Cooking: a "Rotisserie chicken" grocery section, first in the list (before
-- Produce). Cooked chicken goes there. Widens the category check from 011.
ALTER TABLE grocery_category_overrides DROP CONSTRAINT IF EXISTS grocery_category_overrides_category_check;
ALTER TABLE grocery_category_overrides ADD CONSTRAINT grocery_category_overrides_category_check CHECK (
  category IN ('rotisserie_chicken', 'produce', 'bakery', 'pasta', 'meat', 'canned', 'snacks', 'dry', 'frozen', 'dairy', 'frozen_pizza')
);
