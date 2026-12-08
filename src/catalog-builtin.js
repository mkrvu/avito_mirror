// Встроенный справочник категорий и полей Автозагрузки Авито.
//
// ВАЖНО: собран по описанию формата Автозагрузки (autoload.avito.ru/format), а не выгружен из API,
// поэтому это стартовый набор для частых ниш. Списки значений здесь — подсказки (strict: false):
// форма их предлагает, но не запрещает ввести другое. Точные требования Авито видны в отчёте автозагрузки.
// Если API Авито отдаёт справочник (см. catalog.js), он используется вместо этого файла.
//
// Формат узла:   { name, children: [...] }                         — раздел
//                { slug, name, fixed: {Тег: значение}, fields, base } — конечная категория
// fixed  — поля, значение которых определяется самой категорией (Category, OperationType...)
// fields — поля формы: { tag, label, type: text|number|select|textarea, values?, required?, hint?, unit? }
// base   — какие общие поля нужны: { price: true|false } (по умолчанию цена нужна)

const CONDITION = { tag: 'Condition', label: 'Состояние', type: 'select', values: ['Новое', 'Б/у'], required: true };
const AD_TYPE = { tag: 'AdType', label: 'Вид объявления', type: 'select', values: ['Продаю своё', 'Товар приобретен на продажу', 'Товар от производителя'], required: true };

function goods(slug, name, category, goodsTypes) {
  return {
    slug, name, fixed: { Category: category },
    fields: [
      { tag: 'GoodsType', label: 'Вид товара', type: 'select', values: goodsTypes, required: true },
      AD_TYPE, CONDITION,
    ],
  };
}

const FLAT_COMMON = [
  { tag: 'Rooms', label: 'Количество комнат', type: 'select', values: ['Студия', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10 и более', 'Своб. планировка'], required: true },
  { tag: 'Square', label: 'Общая площадь', type: 'number', unit: 'м²', required: true },
  { tag: 'KitchenSpace', label: 'Площадь кухни', type: 'number', unit: 'м²' },
  { tag: 'Floor', label: 'Этаж', type: 'number', required: true },
  { tag: 'Floors', label: 'Этажей в доме', type: 'number', required: true },
  { tag: 'HouseType', label: 'Тип дома', type: 'select', values: ['Кирпичный', 'Панельный', 'Блочный', 'Монолитный', 'Монолитно-кирпичный', 'Деревянный'], required: true },
];

export const BUILTIN_TREE = [
  {
    name: 'Недвижимость',
    children: [
      {
        name: 'Квартиры',
        children: [
          {
            slug: 'flat-sell', name: 'Продам', fixed: { Category: 'Квартиры', OperationType: 'Продам' },
            fields: [
              { tag: 'MarketType', label: 'Вид объекта', type: 'select', values: ['Вторичка', 'Новостройка'], required: true },
              ...FLAT_COMMON,
              { tag: 'PropertyRights', label: 'Право собственности', type: 'select', values: ['Собственник', 'Посредник'] },
            ],
          },
          {
            slug: 'flat-rent', name: 'Сдам', fixed: { Category: 'Квартиры', OperationType: 'Сдам' },
            fields: [
              { tag: 'LeaseType', label: 'Срок аренды', type: 'select', values: ['На длительный срок', 'Посуточно'], required: true },
              ...FLAT_COMMON,
              { tag: 'LeaseDeposit', label: 'Залог', type: 'text', hint: 'Например: Без залога, 0,5 месяца, 1 месяц' },
              { tag: 'LeaseCommissionSize', label: 'Комиссия, %', type: 'number' },
            ],
          },
        ],
      },
      {
        name: 'Дома, дачи, коттеджи',
        children: [{
          slug: 'house-sell', name: 'Продам', fixed: { Category: 'Дома, дачи, коттеджи', OperationType: 'Продам' },
          fields: [
            { tag: 'ObjectType', label: 'Вид объекта', type: 'select', values: ['Дом', 'Дача', 'Коттедж', 'Таунхаус'], required: true },
            { tag: 'Square', label: 'Площадь дома', type: 'number', unit: 'м²', required: true },
            { tag: 'LandArea', label: 'Площадь участка', type: 'number', unit: 'сот.', required: true },
            { tag: 'Floors', label: 'Этажей в доме', type: 'number', required: true },
            { tag: 'WallsType', label: 'Материал стен', type: 'select', values: ['Кирпич', 'Брус', 'Бревно', 'Газоблоки', 'Металл', 'Пеноблоки', 'Сэндвич-панели', 'Ж/б панели', 'Экспериментальные материалы'], required: true },
          ],
        }],
      },
    ],
  },
  {
    name: 'Услуги',
    children: [{
      slug: 'services', name: 'Предложение услуг', fixed: { Category: 'Предложение услуг' },
      fields: [
        { tag: 'ServiceType', label: 'Вид услуги', type: 'select', required: true, values: [
          'Ремонт и отделка', 'Строительство', 'Сантехника', 'Электрика', 'Сборка и ремонт мебели', 'Ремонт и обслуживание техники',
          'Уборка', 'Перевозки и грузчики', 'Красота', 'Обучение, курсы', 'IT, интернет, телеком', 'Деловые услуги', 'Праздники, мероприятия', 'Бытовые услуги'] },
        { tag: 'ServiceSubtype', label: 'Подвид услуги', type: 'text', hint: 'Если Авито требует уточнение вида услуги' },
      ],
    }],
  },
  {
    name: 'Для дома и дачи',
    children: [
      goods('furniture', 'Мебель и интерьер', 'Мебель и интерьер', [
        'Кровати, диваны и кресла', 'Шкафы, комоды и стеллажи', 'Столы и стулья', 'Кухонные гарнитуры', 'Текстиль и ковры', 'Освещение', 'Компьютерные столы и кресла', 'Предметы интерьера, искусство', 'Другое']),
      goods('appliances', 'Бытовая техника', 'Бытовая техника', [
        'Холодильники и морозильные камеры', 'Стиральные машины', 'Плиты', 'Посудомоечные машины', 'Пылесосы', 'Климатическое оборудование', 'Мелкая кухонная техника', 'Другое']),
      goods('building', 'Ремонт и строительство', 'Ремонт и строительство', [
        'Стройматериалы', 'Инструменты', 'Сантехника и сауна', 'Двери', 'Окна и балконы', 'Камины и обогреватели', 'Садовая техника', 'Другое']),
    ],
  },
  {
    name: 'Транспорт',
    children: [{
      slug: 'cars', name: 'Автомобили', fixed: { Category: 'Автомобили' },
      fields: [
        { tag: 'Make', label: 'Марка', type: 'text', required: true },
        { tag: 'Model', label: 'Модель', type: 'text', required: true },
        { tag: 'Year', label: 'Год выпуска', type: 'number', required: true },
        { tag: 'Kilometrage', label: 'Пробег', type: 'number', unit: 'км', required: true },
        { tag: 'VIN', label: 'VIN или номер кузова', type: 'text', required: true },
        { tag: 'BodyType', label: 'Тип кузова', type: 'select', values: ['Седан', 'Хетчбэк', 'Универсал', 'Внедорожник', 'Кроссовер', 'Купе', 'Минивэн', 'Пикап', 'Фургон', 'Кабриолет', 'Лифтбек'], required: true },
        { tag: 'Doors', label: 'Количество дверей', type: 'select', values: ['2', '3', '4', '5'] },
        { tag: 'Color', label: 'Цвет', type: 'text', required: true },
        { tag: 'FuelType', label: 'Тип двигателя', type: 'select', values: ['Бензин', 'Дизель', 'Гибрид', 'Электро', 'Газ'], required: true },
        { tag: 'EngineSize', label: 'Объём двигателя', type: 'number', unit: 'л' },
        { tag: 'Power', label: 'Мощность', type: 'number', unit: 'л.с.' },
        { tag: 'Transmission', label: 'Коробка передач', type: 'select', values: ['Механика', 'Автомат', 'Робот', 'Вариатор'], required: true },
        { tag: 'DriveType', label: 'Привод', type: 'select', values: ['Передний', 'Задний', 'Полный'], required: true },
        { tag: 'WheelType', label: 'Руль', type: 'select', values: ['Левый', 'Правый'], required: true },
        { tag: 'Owners', label: 'Владельцев по ПТС', type: 'select', values: ['1', '2', '3', '4+'] },
        { tag: 'Accident', label: 'Состояние', type: 'select', values: ['Не битый', 'Битый'] },
      ],
    }],
  },
  {
    name: 'Работа',
    children: [{
      slug: 'vacancy', name: 'Вакансии', fixed: { Category: 'Вакансии' }, base: { price: false },
      fields: [
        { tag: 'Industry', label: 'Сфера деятельности', type: 'select', required: true, values: [
          'Строительство', 'Торговля', 'Производство, сырьё, с/х', 'Транспорт, логистика', 'Рестораны, кафе', 'Красота, фитнес, спорт', 'IT, интернет, телеком', 'ЖКХ, эксплуатация', 'Охрана, безопасность', 'Продажи', 'Другое'] },
        { tag: 'JobType', label: 'График работы', type: 'select', values: ['Полный день', 'Сменный график', 'Свободный график', 'Удалённая работа', 'Вахтовый метод', 'Неполный день'], required: true },
        { tag: 'Experience', label: 'Опыт работы', type: 'select', values: ['Не имеет значения', 'Более 1 года', 'Более 3 лет', 'Более 5 лет', 'Более 10 лет'], required: true },
        { tag: 'Salary', label: 'Зарплата', type: 'number', unit: '₽' },
      ],
    }],
  },
];

// slug -> конечный узел (с путём)
export const BUILTIN_LEAVES = new Map();
(function walk(nodes, path) {
  for (const n of nodes) {
    const p = [...path, n.name];
    if (n.children) walk(n.children, p);
    else BUILTIN_LEAVES.set(n.slug, { ...n, path: p });
  }
})(BUILTIN_TREE, []);
