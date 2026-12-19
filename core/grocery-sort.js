// The grocery list's automatic order (SPEC.md, Cooking): categories, the
// keyword map, the "pizza = frozen pizza" rule and the dairy order.
// Pure functions; remembered corrections and the Claude fallback live elsewhere.

const CATEGORIES = [
  { id: "rotisserie_chicken", label: "Rotisserie chicken" },
  { id: "produce", label: "Produce" },
  { id: "bakery", label: "Cereal and bakery" },
  { id: "pasta", label: "Pasta" },
  { id: "meat", label: "Meat" },
  { id: "canned", label: "Canned goods" },
  { id: "snacks", label: "Snacks and drinks" },
  { id: "dry", label: "Dry goods and spices" },
  { id: "frozen", label: "Frozen" },
  { id: "dairy", label: "Dairy" },
  { id: "frozen_pizza", label: "Frozen pizza" }
];
const CATEGORY_IDS = new Set(CATEGORIES.map((category) => category.id));
const CATEGORY_ORDER = new Map(CATEGORIES.map((category, index) => [category.id, index]));

// The site's 13 sections, used only when neither the keyword map nor Claude can decide.
const SITE_FALLBACK = {
  "Produce": "produce",
  "Meat & Seafood": "meat",
  "Dairy & Eggs": "dairy",
  "Bakery": "bakery",
  "Grains & Pasta": "dry",
  "Canned & Jarred": "canned",
  "Frozen": "frozen",
  "Spices & Seasonings": "dry",
  "Oils": "dry",
  "Sauces & Condiments": "dry",
  "Beverages": "snacks",
  "Snacks": "snacks"
};

// Checked in order; the first match wins, so phrases come before single words
// ("peanut butter" before "butter", "frozen peas" before "peas").
const KEYWORD_RULES = [
  ["frozen", ["frozen", "ice cream", "popsicle", "popsicles", "frozen fries", "french fries", "tater tots", "frozen vegetables", "ice"]],
  // Cooked chicken means a store rotisserie chicken (its own section, first in the list).
  ["rotisserie_chicken", ["rotisserie chicken", "rotisserie", "cooked chicken", "shredded chicken", "precooked chicken",
    "pre-cooked chicken", "roast chicken", "roasted chicken"]],
  ["canned", ["canned", "tomato paste", "tomato sauce", "diced tomatoes", "crushed tomatoes", "whole tomatoes", "stewed tomatoes",
    "coconut milk", "chicken broth", "beef broth", "vegetable broth", "chicken stock", "beef stock", "vegetable stock", "broth", "stock",
    "black beans", "kidney beans", "pinto beans", "cannellini beans", "refried beans", "baked beans", "chickpeas", "garbanzo beans",
    "beans", "soup", "tuna", "canned corn", "olives", "artichoke hearts", "pumpkin puree", "evaporated milk", "condensed milk"]],
  ["dairy", ["sour cream", "cream cheese", "cottage cheese", "whipping cream", "heavy cream", "half and half"]],
  ["dry", ["peanut butter", "almond butter", "lime juice", "lemon juice", "black pepper", "pepper flakes", "red pepper flakes", "cayenne pepper", "garlic powder",
    "onion powder", "chili powder", "curry powder", "baking soda", "baking powder", "bread crumbs", "breadcrumbs", "panko",
    "soy sauce", "hot sauce", "bbq sauce", "fish sauce", "worcestershire sauce", "maple syrup", "corn starch", "cornstarch",
    "olive oil", "vegetable oil", "canola oil", "sesame oil", "coconut oil", "oil", "vinegar", "flour", "sugar", "brown sugar",
    "salt", "rice", "quinoa", "couscous", "lentils", "oats", "rolled oats", "yeast", "honey", "ketchup", "mustard", "mayo",
    "mayonnaise", "salsa", "vanilla", "cocoa", "chocolate chips", "bouillon", "spice", "spices", "seasoning", "cumin", "paprika",
    "oregano", "thyme", "cinnamon", "nutmeg", "turmeric", "coriander", "bay leaves", "chili flakes", "italian seasoning", "pesto",
    "jam", "syrup", "nutella", "tahini", "sesame seeds"]],
  ["pasta", ["pasta", "spaghetti", "penne", "macaroni", "noodles", "noodle", "lasagna", "lasagne", "fettuccine", "linguine",
    "rigatoni", "fusilli", "rotini", "orzo", "ramen", "gnocchi", "tortellini", "ravioli", "egg noodles", "udon"]],
  ["bakery", ["bread", "baguette", "bagel", "bagels", "wrap", "wraps", "tortilla", "tortillas", "pita", "naan", "bun", "buns",
    "rolls", "english muffins", "muffins", "croissant", "croissants", "cereal", "granola", "pancake mix"]],
  ["meat", ["chicken", "chicken breast", "chicken thighs", "beef", "ground beef", "steak", "pork", "pork chops", "bacon",
    "sausage", "sausages", "ham", "turkey", "ground turkey", "lamb", "salmon", "fish", "cod", "tilapia", "shrimp", "prawns",
    "prosciutto", "pepperoni", "salami", "chorizo", "deli meat", "hot dogs", "meatballs"]],
  ["snacks", ["chips", "crackers", "cookies", "chocolate", "candy", "popcorn", "pretzels", "nuts", "almonds", "peanuts",
    "cashews", "trail mix", "granola bars", "protein bars", "juice", "orange juice", "soda", "pop", "sparkling water", "water",
    "coffee", "tea", "beer", "wine", "kombucha", "gatorade", "energy drink", "lemonade"]],
  ["dairy", ["butter", "milk", "cheese", "parmesan", "mozzarella", "cheddar", "feta", "ricotta", "brie", "goat cheese",
    "yogurt", "yoghurt", "greek yogurt", "cream", "eggs", "egg", "kefir"]],
  ["produce", ["onion", "onions", "red onion", "green onions", "scallions", "garlic", "potato", "potatoes", "sweet potatoes",
    "tomato", "tomatoes", "cherry tomatoes", "lettuce", "spinach", "kale", "arugula", "carrot", "carrots", "celery",
    "bell pepper", "bell peppers", "peppers", "pepper", "jalapeno", "jalapenos", "cucumber", "zucchini", "broccoli",
    "cauliflower", "cabbage", "mushrooms", "mushroom", "corn", "peas", "green beans", "asparagus", "eggplant", "squash",
    "avocado", "avocados", "lemon", "lemons", "lime", "limes", "apple", "apples", "banana", "bananas", "orange", "oranges",
    "berries", "strawberries", "blueberries", "raspberries", "grapes", "pear", "pears", "peaches", "mango", "pineapple",
    "watermelon", "cilantro", "parsley", "basil", "mint", "dill", "rosemary", "ginger", "herbs", "salad", "tofu", "sprouts"]]
];

function cleanName(name) {
  return String(name || "")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9&' -]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function singular(word) {
  if (/(ss|us)$/.test(word) || word.length <= 3) return word;
  if (/ies$/.test(word)) return `${word.slice(0, -3)}y`;
  if (/(oes|ches|shes|xes)$/.test(word)) return word.slice(0, -2);
  if (/s$/.test(word)) return word.slice(0, -1);
  return word;
}

// The key a remembered category is stored under: "Red Onions" and "red onion" share it.
function nameKey(name) {
  const words = cleanName(name).split(" ").filter(Boolean);
  if (!words.length) return "";
  words[words.length - 1] = singular(words[words.length - 1]);
  return words.join(" ").slice(0, 120);
}

// Only names ending in "pizza": "pepperoni pizza", not "pizza sauce" or "pizza dough".
function isPizza(name) {
  return /\bpizzas?$/.test(cleanName(name));
}

function containsPhrase(text, phrase) {
  return new RegExp(`(^| )${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`).test(text);
}

function keywordCategory(name) {
  const text = cleanName(name);
  if (!text) return null;
  for (const [category, phrases] of KEYWORD_RULES) {
    if (phrases.some((phrase) => containsPhrase(text, phrase))) return category;
  }
  return null;
}

// Dairy order: sour cream, butter, any other dairy, yogurt, cheese, milk.
function dairyRank(name) {
  const text = cleanName(name);
  if (containsPhrase(text, "sour cream")) return 0;
  if (/(^| )butter( |$)/.test(text) && !/(peanut|almond|apple) butter/.test(text)) return 1;
  if (/(^| )(yogurt|yoghurt)( |$)/.test(text)) return 3;
  if (/(^| )(cheese|parmesan|mozzarella|cheddar|feta|ricotta|brie)( |$)/.test(text)) return 4;
  if (/(^| )milk( |$)/.test(text)) return 5;
  return 2;
}

// Decides one item's category. memory: Map(nameKey -> { category, source }).
// Pizza always wins; then your corrections; then the keyword map; then what
// Claude decided earlier; then the site's own section as a last resort.
function categorize(item, memory = new Map()) {
  if (isPizza(item.name)) return { category: "frozen_pizza", locked: true, known: true };
  const remembered = memory.get(nameKey(item.name));
  if (remembered?.source === "user") return { category: remembered.category, locked: false, known: true };
  const keyword = keywordCategory(item.name);
  if (keyword) return { category: keyword, locked: false, known: true };
  if (remembered) return { category: remembered.category, locked: false, known: true };
  return { category: SITE_FALLBACK[item.category] || "dry", locked: false, known: false };
}

function sortItems(items) {
  return [...items].sort((left, right) =>
    CATEGORY_ORDER.get(left.hubCategory) - CATEGORY_ORDER.get(right.hubCategory) ||
    (left.hubCategory === "dairy" ? dairyRank(left.name) - dairyRank(right.name) : 0) ||
    cleanName(left.name).localeCompare(cleanName(right.name)) ||
    Number(left.id) - Number(right.id)
  );
}

const UNIT_WORDS = new Set([
  "t", "tsp", "tsps", "teaspoon", "teaspoons", "tbsp", "tbsps", "tbs", "tbl", "tablespoon", "tablespoons",
  "c", "cup", "cups", "pt", "pint", "pints", "qt", "quart", "quarts", "gal", "gallon", "gallons",
  "ml", "milliliter", "milliliters", "millilitre", "millilitres", "l", "liter", "liters", "litre", "litres",
  "mg", "milligram", "milligrams", "g", "gr", "gram", "grams", "kg", "kilogram", "kilograms",
  "oz", "ounce", "ounces", "lb", "lbs", "pound", "pounds", "clove", "cloves", "can", "cans",
  "slice", "slices", "piece", "pieces", "stick", "sticks", "pinch", "pinches", "dash", "dashes",
  "bunch", "bunches", "package", "packages", "pkg", "jar", "jars", "bottle", "bottles",
  "head", "heads", "sprig", "sprigs", "knob", "knobs"
]);
const QUANTITY = /^(\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?|[½⅓⅔¼¾⅛])(?=\s|$|[a-zA-Z])/;

// "2 onions" -> { quantity: "2", unit: null, name: "onions" }; "500 g ground beef"
// and "1 1/2 cups milk" keep their unit. The site normalizes and merges them.
function parseLine(line) {
  let text = String(line || "").replace(/^[-*•\s]+/, "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  let quantity = null;
  let unit = null;
  const amount = text.match(QUANTITY);
  if (amount) {
    quantity = amount[1];
    text = text.slice(amount[0].length).trim();
    const word = text.match(/^([A-Za-z]+)\.?(?:\s+of)?\s+(.+)$/);
    if (word && UNIT_WORDS.has(word[1].toLowerCase())) {
      unit = word[1].toLowerCase();
      text = word[2].trim();
    }
  }
  const name = text.replace(/^x\s+/i, "").slice(0, 120);
  if (!name) return null;
  return { name, quantity, unit };
}

module.exports = {
  CATEGORIES,
  CATEGORY_IDS,
  categorize,
  cleanName,
  dairyRank,
  isPizza,
  keywordCategory,
  nameKey,
  parseLine,
  sortItems
};
