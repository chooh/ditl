// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from './App'
import { compilePdf, loadCompiler } from './typst/compiler'

// Настоящий компилятор — WASM из сети; здесь проверяется только, что PDF собираются сразу.
vi.mock('./typst/compiler', () => ({
  compilePdf: vi.fn(async () => new TextEncoder().encode('%PDF-1.7')),
  loadCompiler: vi.fn(async () => {}),
  TypstError: class extends Error {},
}))

// Сценарии целиком через userEvent идут до 4 с локально, а на раннере GitHub Actions — заметно
// дольше; стандартных 5 с не хватает.
vi.setConfig({ testTimeout: 20_000 })

beforeAll(() => {
  // В jsdom нет scrollIntoView, scrollTo и ResizeObserver — их вызывают разделы,
  // экран результата и CodeSnippet из Carbon.
  Element.prototype.scrollIntoView = () => {}
  window.scrollTo = () => {}
  URL.createObjectURL ??= () => 'blob:test'
  URL.revokeObjectURL ??= () => {}
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})
// Приветствие уже видели — сразу форма (приветствие проверяется отдельно).
beforeEach(() => localStorage.setItem('ditl.onboarded', '1'))
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.mocked(compilePdf).mockClear()
  vi.mocked(loadCompiler).mockClear()
})

type User = ReturnType<typeof userEvent.setup>

/** Кнопка шага в индикаторе; её имя — «Act: de completat», «Imobil: 1 câmp de corectat»… */
const step = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}(:|$)`) })
const stepStatus = (name: string) => step(name).getAttribute('aria-label')
const goTo = (user: User, name: string) => user.click(step(name))
/** Заголовок открытого шага: заголовки скрытых шагов недоступны. */
const currentStep = () => screen.getByRole('heading', { level: 2 }).textContent
/** Заголовок открытого подэтапа (есть, когда подэтапов в разделе несколько). */
const currentSubStep = () => screen.getByRole('heading', { level: 3 }).textContent
/** Подэтап открытого раздела — по шагу индикатора подэтапов («Sediul: de completat»). */
const goToSub = (user: User, step: string) => user.click(screen.getByRole('button', { name: new RegExp(`^${step}:`) }))
const input = (label: string, i = 0) => screen.getAllByLabelText(label)[i] as HTMLInputElement
const fillSample = (user: User) => user.click(screen.getByRole('button', { name: 'Completează cu date de test' }))

/** Скачивания .typ: содержимое blob'ов по порядку. */
function captureDownloads() {
  const blobs: Blob[] = []
  URL.createObjectURL = (b: Blob) => (blobs.push(b), 'blob:test')
  URL.revokeObjectURL = () => {}
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  return blobs
}

describe('мастер', () => {
  it('сначала открыт первый раздел; шаги показывают статус', () => {
    render(<App />)
    expect(currentStep()).toBe('Contribuabilul (persoana juridică)')
    expect(step('Contribuabil').getAttribute('aria-current')).toBe('step')
    expect(stepStatus('Imobil')).toBe('Imobil: de completat')
    // Без ошибок, но не подтверждён — ещё не готов.
    expect(stepStatus('Scutiri')).toBe('Scutiri: de completat')
    expect(stepStatus('Semnături')).toBe('Semnături: de completat')
  })

  it('раздел без ошибок готов только после «Continuă», переход по индикатору не в счёт', async () => {
    const user = userEvent.setup()
    render(<App />)
    await goTo(user, 'Scutiri')
    await goTo(user, 'Anexe')
    expect(stepStatus('Scutiri')).toBe('Scutiri: de completat')

    await user.click(screen.getByRole('button', { name: 'Continuă: Semnături' }))
    expect(stepStatus('Anexe')).toBe('Anexe: gata')
    expect(stepStatus('Scutiri')).toBe('Scutiri: de completat')
  })

  it('«Continuă» идёт по подэтапам и показывает ошибки покинутого подэтапа', async () => {
    const user = userEvent.setup()
    render(<App />)
    expect(currentSubStep()).toBe('Date de identificare')
    await user.type(screen.getByLabelText('Denumire contribuabil'), 'Exemplu SRL')
    await user.click(screen.getByRole('button', { name: 'Continuă: Contact și comunicare' }))

    expect(currentStep()).toBe('Contribuabilul (persoana juridică)')
    expect(currentSubStep()).toBe('Contact și comunicare')
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 3 }))
    await waitFor(() => expect(input('CUI').getAttribute('aria-invalid')).toBe('true'))
    // Раздел ещё не покинут — в индикаторе ошибок нет.
    expect(stepStatus('Contribuabil')).toBe('Contribuabil: de completat')
    expect(screen.getByRole('button', { name: 'Identificare: conține erori' })).toBeTruthy()
  })

  it('с последнего подэтапа «Continuă» ведёт в следующий раздел и показывает ошибки покинутого', async () => {
    const user = userEvent.setup()
    render(<App />)
    await goToSub(user, 'Alte adrese')
    await user.click(screen.getByRole('button', { name: 'Continuă: Semnatar' }))

    expect(currentStep()).toBe('Semnatarul declarațiilor')
    expect(currentSubStep()).toBe('Calitatea și datele personale')
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 2 }))
    expect(stepStatus('Contribuabil')).toMatch(/^Contribuabil: \d+ câmpuri de corectat$/)
  })

  it('на любой шаг можно перейти по индикатору, «Înapoi» ведёт к предыдущему', async () => {
    const user = userEvent.setup()
    render(<App />)
    await goTo(user, 'Scutiri')
    expect(currentStep()).toBe('Scutiri la impozitul pe teren (dacă este cazul)')

    // Назад — на последний подэтап предыдущего раздела.
    await user.click(screen.getByRole('button', { name: 'Înapoi' }))
    expect(currentStep()).toBe('Imobilul: clădire și teren')
    expect(currentSubStep()).toBe('Terenul')
  })

  it('тестовые данные: все разделы готовы, открыта проверка со сводкой', async () => {
    const user = userEvent.setup()
    render(<App />)
    await fillSample(user)

    expect(currentStep()).toBe('Verificarea dosarului')
    expect(screen.getByText(/Secțiuni gata: 7 din 7/)).toBeTruthy()
    expect(stepStatus('Contribuabil')).toBe('Contribuabil: gata')
    expect(screen.getByText('Exemplu Construcții Țărănești S.R.L. · CUI 18547290 · București')).toBeTruthy()
    expect(screen.getByText('nr. 1234/2023 din 15.03.2023')).toBeTruthy()
    expect(screen.getByText('Șos. Mihai Bravu nr. 200, bl. P1, sc. B, et. 5, ap. 18 · București')).toBeTruthy()
  })

  it('отправка с ошибками открывает раздел и ставит фокус на первое ошибочное поле', async () => {
    const user = userEvent.setup()
    render(<App />)
    await fillSample(user)
    // Сломать одно поле в разделе объекта и вернуться к проверке.
    await user.click(screen.getByRole('button', { name: 'Modifică: Imobilul: clădire și teren' }))
    // Открыт только подэтап адреса: поля скрытых подэтапов getByRole не видит.
    const locality = () => screen.getByRole('textbox', { name: 'Municipiul / orașul / comuna' })
    await user.clear(locality())
    await goTo(user, 'Verificare')
    expect(stepStatus('Imobil')).toBe('Imobil: 1 câmp de corectat')
    // Уйти с этого подэтапа — отправка всё равно откроет именно его.
    await user.click(screen.getByRole('button', { name: 'Modifică: Imobilul: clădire și teren' }))
    await goToSub(user, 'Terenul')
    await goTo(user, 'Verificare')

    await user.click(screen.getByRole('button', { name: 'Generează documentele' }))

    expect(currentStep()).toBe('Imobilul: clădire și teren')
    expect(currentSubStep()).toBe('Adresa')
    expect(document.activeElement).toBe(locality())
    // У каждого TextInput Carbon есть (пустой) role="alert" — ищем общее сообщение формы.
    expect(screen.getByText(/conține erori/).closest('[role="alert"]')).toBeTruthy()
  })

  it('ошибка группы полей: фокус на её сообщение в открытом подэтапе', async () => {
    const user = userEvent.setup()
    render(<App />)
    await fillSample(user)
    await user.click(screen.getByRole('button', { name: 'Modifică: Imobilul: clădire și teren' }))
    await goToSub(user, 'Terenul')
    await user.clear(input('Terenuri cu construcții (m²)'))
    await goTo(user, 'Verificare')

    await user.click(screen.getByRole('button', { name: 'Generează documentele' }))

    expect(currentSubStep()).toBe('Terenul')
    expect(document.activeElement).toBe(screen.getByText('Completați suprafața cel puțin la o categorie de folosință'))
  })

  it('сообщение об ошибках называет оставшиеся разделы и исчезает, когда ошибок нет', async () => {
    const user = userEvent.setup()
    render(<App />)
    await fillSample(user)
    await goTo(user, 'Act')
    await user.clear(input('Nr. act'))
    await goTo(user, 'Imobil')
    await user.clear(input('Strada', 3))
    await goTo(user, 'Verificare')
    await user.click(screen.getByRole('button', { name: 'Generează documentele' }))
    expect(screen.getByText(/corectați câmpurile marcate în secțiunile Act, Imobil/)).toBeTruthy()

    await user.type(input('Nr. act'), '1/2023')
    expect(screen.getByText(/corectați câmpurile marcate în secțiunea Imobil\./)).toBeTruthy()

    await goTo(user, 'Imobil')
    await user.type(input('Strada', 3), 'Șos. Mihai Bravu')
    expect(screen.queryByText(/conține erori/)).toBeNull()
  })
})

describe('подэтапы и подсказки', () => {
  it('индикатор подэтапов переводит между ними', async () => {
    const user = userEvent.setup()
    render(<App />)
    expect(screen.getByText('Subetapa 1 din 5')).toBeTruthy()
    await goToSub(user, 'Sediul')

    expect(currentSubStep()).toBe('Sediul')
    expect(screen.getByText('Subetapa 4 din 5')).toBeTruthy()
    // Покинутый подэтап с ошибками помечен.
    expect(screen.getByRole('button', { name: 'Identificare: conține erori' })).toBeTruthy()
  })

  it('у объекта четыре подэтапа', async () => {
    const user = userEvent.setup()
    render(<App />)
    await goTo(user, 'Imobil')

    expect(currentSubStep()).toBe('Adresa')
    expect(screen.getByText('Subetapa 1 din 4')).toBeTruthy()
  })

  it('«Ajutor» в шапке открывает советы к открытому экрану', async () => {
    const user = userEvent.setup()
    render(<App />)
    await goTo(user, 'Semnatar')
    await user.click(screen.getByRole('button', { name: 'Ajutor' }))

    const panel = document.getElementById('help-panel')!
    expect(within(panel).getByRole('heading', { name: 'Cine semnează declarațiile' })).toBeTruthy()
    expect(within(panel).getByText(/CNP-ul are 13 cifre/)).toBeTruthy()
    // Та же кнопка закрывает панель.
    await user.click(screen.getByRole('button', { name: 'Închide ajutorul' }))
    expect(within(panel).queryByText(/CNP-ul are 13 cifre/)).toBeNull()
  })

  it('«Mai multe sfaturi» открывает панель с советами к подэтапу', async () => {
    const user = userEvent.setup()
    render(<App />)
    await goToSub(user, 'Cont bancar')
    await user.click(screen.getByRole('button', { name: 'Mai multe sfaturi' }))

    expect(within(document.getElementById('help-panel')!).getByText(/IBAN-ul românesc are 24 de caractere/)).toBeTruthy()
  })

  it('скидка: поля — только при «Da», «Nu» их очищает', async () => {
    const user = userEvent.setup()
    render(<App />)
    await goTo(user, 'Scutiri')
    expect(input('În cotă de').closest('.grid')!.hasAttribute('hidden')).toBe(true)

    await user.click(screen.getByLabelText('Da'))
    await user.type(input('În cotă de'), '50%')
    await user.click(screen.getByLabelText('Nu'))
    expect(input('În cotă de').value).toBe('')
    expect(input('În cotă de').closest('.grid')!.hasAttribute('hidden')).toBe(true)
  })

  it('без типа здания стоимость не заполнить — кнопка ведёт к выбору типа', async () => {
    const user = userEvent.setup()
    render(<App />)
    await goTo(user, 'Imobil')
    await goToSub(user, 'Valoarea')
    await user.click(screen.getByRole('button', { name: 'Alege tipul clădirii' }))

    expect(currentSubStep()).toBe('Clădirea')
  })
})

describe('приветствие', () => {
  beforeEach(() => localStorage.removeItem('ditl.onboarded'))

  it('показывается при первом открытии, «Începe completarea» открывает форму и больше не показывается', async () => {
    const user = userEvent.setup()
    render(<App />)
    expect(screen.getByRole('heading', { level: 1, name: 'Declarațiile ITL 002 și ITL 004, pas cu pas' })).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'Începe completarea' }))
    expect(currentStep()).toBe('Contribuabilul (persoana juridică)')
    cleanup()
    render(<App />)
    expect(currentStep()).toBe('Contribuabilul (persoana juridică)')
  })

  it('пример открывается заполненным, на проверке', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Vezi un exemplu completat' }))

    expect(currentStep()).toBe('Verificarea dosarului')
    expect(screen.getByText(/Secțiuni gata: 7 din 7/)).toBeTruthy()
  })
  it('название в шапке снова открывает приветствие, форма остаётся как была', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Începe completarea' }))
    await goTo(user, 'Semnatar')
    await user.type(input('Numele'), 'Popescu')
    await user.click(screen.getByRole('link', { name: /Declarații fiscale/ }))

    expect(screen.getByRole('heading', { level: 1, name: 'Declarațiile ITL 002 și ITL 004, pas cu pas' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Ajutor' }))
    expect(within(document.getElementById('help-panel')!).getByRole('heading', { name: 'Cum funcționează' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Închide ajutorul' }))

    await user.click(screen.getByRole('button', { name: 'Continuă completarea' }))
    expect(currentStep()).toBe('Semnatarul declarațiilor')
    expect(input('Numele').value).toBe('Popescu')
    // Советы — снова к открытому разделу.
    await user.click(screen.getByRole('button', { name: 'Ajutor' }))
    expect(within(document.getElementById('help-panel')!).getByRole('heading', { name: 'Cine semnează declarațiile' })).toBeTruthy()
  })
})

describe('черновики', () => {
  /** Перезагрузка страницы: размонтирование дописывает несохранённое, затем форма монтируется заново. */
  const reload = () => {
    cleanup()
    render(<App />)
  }

  it('введённые данные переживают перезагрузку', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.type(screen.getByLabelText('Denumire contribuabil'), 'Exemplu SRL')
    reload()

    expect(input('Denumire contribuabil').value).toBe('Exemplu SRL')
    expect(screen.getByText(/Ciornă salvată automat/)).toBeTruthy()
  })

  it('подтверждённые разделы переживают перезагрузку', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.type(screen.getByLabelText('Denumire contribuabil'), 'Exemplu SRL')
    await goTo(user, 'Scutiri')
    await user.click(screen.getByRole('button', { name: 'Continuă: Anexe' }))
    reload()

    expect(stepStatus('Scutiri')).toBe('Scutiri: gata')
    expect(stepStatus('Anexe')).toBe('Anexe: de completat')
    // Открыт первый неготовый раздел.
    expect(currentStep()).toBe('Contribuabilul (persoana juridică)')
  })

  it('пустая форма черновик не создаёт', () => {
    render(<App />)
    reload()
    expect(screen.getByRole('button', { name: 'Ciornele mele (0)' })).toHaveProperty('disabled', true)
  })

  it('восстановленный готовый черновик открывается на проверке', async () => {
    const user = userEvent.setup()
    render(<App />)
    await fillSample(user)
    reload()

    expect(currentStep()).toBe('Verificarea dosarului')
    expect(screen.getByText(/Secțiuni gata: 7 din 7/)).toBeTruthy()
  })

  it('новое досье не затирает прежнее, его можно открыть из списка', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.type(screen.getByLabelText('Denumire contribuabil'), 'Prima SRL')
    await user.click(screen.getByRole('button', { name: 'Dosar nou' }))
    expect(input('Denumire contribuabil').value).toBe('')

    await user.type(screen.getByLabelText('Denumire contribuabil'), 'A doua SRL')
    reload()
    expect(input('Denumire contribuabil').value).toBe('A doua SRL')

    await user.click(screen.getByRole('button', { name: 'Ciornele mele (2)' }))
    await user.click(screen.getByRole('button', { name: /^Prima SRL/ }))
    expect(input('Denumire contribuabil').value).toBe('Prima SRL')
  })

  it('досье той же фирмы: реквизиты и подписант копируются, акт и объект — нет', async () => {
    const user = userEvent.setup()
    render(<App />)
    await fillSample(user)
    await user.click(screen.getByRole('button', { name: 'Dosar nou pentru această firmă' }))

    expect(screen.getByRole('button', { name: 'Ciornele mele (2)' })).toBeTruthy()
    expect(stepStatus('Contribuabil')).toBe('Contribuabil: gata')
    expect(stepStatus('Semnatar')).toBe('Semnatar: gata')
    expect(currentStep()).toBe('Actul de dobândire')
    expect(input('Nr. act').value).toBe('')
    expect(input('Strada', 3).value).toBe('')
  })

  it('досье той же фирмы и договора: ещё акт и адрес дома, открыт объект', async () => {
    const user = userEvent.setup()
    render(<App />)
    await fillSample(user)
    await user.click(screen.getByRole('button', { name: 'Dosar nou pentru această firmă și contractul' }))

    expect(screen.getByRole('button', { name: 'Ciornele mele (2)' })).toBeTruthy()
    expect(stepStatus('Act')).toBe('Act: gata')
    expect(currentStep()).toBe('Imobilul: clădire și teren')
    expect(currentSubStep()).toBe('Adresa')
    expect(input('Nr. act').value).toBe('1234/2023')
    expect(input('Strada', 3).value).toBe('Șos. Mihai Bravu')
    expect(input('Ap.').value).toBe('')
  })

  it('удаление открытого черновика очищает форму', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const user = userEvent.setup()
    render(<App />)
    await user.type(screen.getByLabelText('Denumire contribuabil'), 'Exemplu SRL')
    reload()

    await user.click(screen.getByRole('button', { name: 'Ciornele mele (1)' }))
    await user.click(screen.getByRole('button', { name: 'Șterge ciorna Exemplu SRL' }))
    expect(input('Denumire contribuabil').value).toBe('')
    reload()
    expect(screen.getByRole('button', { name: 'Ciornele mele (0)' })).toHaveProperty('disabled', true)
  })
})

describe('документы', () => {
  it('ITL 002 и ITL 004: PDF собираются сразу, .typ — для специалистов', async () => {
    const blobs = captureDownloads()
    const user = userEvent.setup()
    render(<App />)
    await fillSample(user)
    await user.click(screen.getByRole('button', { name: 'Generează documentele' }))
    expect(screen.getByTitle('Se pregătesc documentele')).toBeTruthy()

    await screen.findByRole('heading', { name: 'Documentele sunt gata' }, { timeout: 3000 })
    expect(screen.getByText(/S-au pregătit 2 declarații\./)).toBeTruthy()
    expect(compilePdf).toHaveBeenCalledTimes(2)
    expect(await screen.findByTitle('Previzualizare PDF')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Descarcă PDF' })).toBeTruthy()
    // Готовый PDF не пересобирается при показе.
    expect(compilePdf).toHaveBeenCalledTimes(2)

    // Файлы .typ — в свёрнутом разделе для специалистов.
    await user.click(screen.getByRole('button', { name: 'Pentru specialiști: fișierele Typst' }))
    const files = within(screen.getByRole('list', { name: 'Fișiere Typst' }))
      .getAllByText(/^ITL\d+_.*\.typ$/)
      .map((f) => f.textContent)
    expect(files).toEqual(['ITL002_18547290.typ', 'ITL004_18547290.typ'])

    await user.click(screen.getByRole('button', { name: 'Descarcă ITL004_18547290.typ' }))
    const source = await blobs.at(-1)!.text()
    expect(source).toMatch(/^\/\/ Declarație fiscală ITL 004/)
    expect(source).toContain('denumire: "Exemplu Construcții Țărănești S.R.L."')
    expect(source).toContain('nrAct: "1234/2023"')
  })

  it('компилятор начинает грузиться на проверке; не загрузился — документы открываются, PDF можно повторить', async () => {
    vi.mocked(compilePdf).mockRejectedValue(new Error('offline'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const user = userEvent.setup()
    render(<App />)
    await fillSample(user)
    expect(loadCompiler).toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Generează documentele' }))
    await screen.findByRole('heading', { name: 'Documentele sunt gata' }, { timeout: 3000 })
    expect(await screen.findByText(/Motorul de tipărire nu a putut fi încărcat/)).toBeTruthy()

    vi.mocked(compilePdf).mockResolvedValue(new TextEncoder().encode('%PDF-1.7'))
    await user.click(screen.getByRole('button', { name: 'Încearcă din nou' }))
    expect(await screen.findByTitle('Previzualizare PDF')).toBeTruthy()
  })

  it('второй PDF не собрался — первый остаётся готовым, пересобирается только второй', async () => {
    vi.mocked(compilePdf)
      .mockResolvedValueOnce(new TextEncoder().encode('%PDF-1.7'))
      .mockRejectedValueOnce(new Error('offline'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const user = userEvent.setup()
    render(<App />)
    await fillSample(user)

    await user.click(screen.getByRole('button', { name: 'Generează documentele' }))
    await screen.findByRole('heading', { name: 'Documentele sunt gata' }, { timeout: 3000 })
    expect(await screen.findByTitle('Previzualizare PDF')).toBeTruthy()
    expect(compilePdf).toHaveBeenCalledTimes(2)

    await user.selectOptions(screen.getByLabelText('Documentul'), '1')
    expect(await screen.findByTitle('Previzualizare PDF')).toBeTruthy()
    expect(compilePdf).toHaveBeenCalledTimes(3)
  })
})
