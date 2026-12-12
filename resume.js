/*
 * Lampa plugin: «Продолжить просмотр»
 * Добавляет на главный экран ряд с тем, что вы смотрели:
 *   - серия не досмотрена  -> эта же серия
 *   - серия досмотрена     -> следующая серия
 *   - фильм не досмотрен   -> фильм
 * По нажатию открывает карточку и сразу запускает онлайн-источник
 * на нужной серии (если не получилось — просто подсвечивает её).
 *
 * Данные берутся из внутреннего таймлайна Лампы (localStorage, file_view*).
 */
(function () {
    'use strict';

    if (window.plugin_resume_row) return;
    window.plugin_resume_row = true;

    var DONE_PERCENT = 90;   // с этого процента серия считается досмотренной
    var MIN_PERCENT  = 3;    // меньше этого — случайный запуск, не показываем
    var MAX_ITEMS    = 20;
    var MAX_AGE_DAYS = 120;  // старше — не показываем
    var ROW_TITLE    = 'Продолжить просмотр';

    var pending = null;      // {id, season, episode, tries}


    /* ---------- данные таймлайна ---------- */

    // key вида tv_123 / movie_456 (см. Timeline.link). Источники кроме tmdb/cub пропускаем.
    function parseKey(key) {
        var m = /^(tv|movie)_(\d+)$/.exec(key || '');
        return m ? { method: m[1], id: parseInt(m[2], 10) } : null;
    }

    function readTimeline() {
        var name = Lampa.Timeline && Lampa.Timeline.filename ? Lampa.Timeline.filename() : 'file_view';
        var all  = Lampa.Storage.get(name, {}) || {};
        var list = [];
        var minTs = Date.now() - MAX_AGE_DAYS * 864e5;

        Object.keys(all).forEach(function (hash) {
            var r = all[hash];
            if (!r || typeof r !== 'object' || !r.card || !r.updated) return;
            if (r.updated < minTs) return;
            list.push(r);
        });

        return list;
    }

    // последняя запись по каждой карточке
    function latestPerCard(list) {
        var map = {};
        list.forEach(function (r) {
            var cur = map[r.card];
            if (!cur) return (map[r.card] = r);
            if (r.updated > cur.updated) map[r.card] = r;
        });
        return Object.keys(map).map(function (k) { return map[k]; })
            .sort(function (a, b) { return b.updated - a.updated; });
    }

    /* ---------- вычисление цели ---------- */

    function tmdb(path, ok, fail) {
        Lampa.Api.sources.tmdb.get(path, {}, ok, fail || function () { ok(null); });
    }

    function aired(json, season, episode) {
        var last = json.last_episode_to_air;
        if (!last) return true;
        if (season < last.season_number) return true;
        return season === last.season_number && episode <= last.episode_number;
    }

    // -> {card, season, episode, percent} | null
    function resolve(rec, done) {
        var k = parseKey(rec.card);
        if (!k) return done(null);

        if (k.method === 'movie') {
            if (rec.percent >= DONE_PERCENT || rec.percent < MIN_PERCENT) return done(null);
            return tmdb('movie/' + k.id, function (json) {
                done(json ? { card: json, percent: rec.percent } : null);
            });
        }

        tmdb('tv/' + k.id, function (json) {
            if (!json || !json.seasons) return done(null);

            var season = parseInt(rec.season, 10);
            var ep     = parseInt(rec.episode, 10);
            var pct    = rec.percent || 0;

            if (pct < MIN_PERCENT && pct < DONE_PERCENT) return done(null);

            if (pct >= DONE_PERCENT) {
                var s = json.seasons.filter(function (x) { return x.season_number === season; })[0];
                ep += 1;
                pct = 0;
                if (!s || ep > s.episode_count) {
                    // следующий сезон
                    var next = json.seasons.filter(function (x) {
                        return x.season_number === season + 1 && x.episode_count > 0;
                    })[0];
                    if (!next) return done(null);   // сериал досмотрен
                    season = next.season_number;
                    ep = 1;
                }
            }

            if (!aired(json, season, ep)) return done(null); // следующая серия ещё не вышла

            done({ card: json, season: season, episode: ep, percent: pct });
        });
    }

    function build(callback) {
        var recs = latestPerCard(readTimeline()).slice(0, MAX_ITEMS * 2);
        var out = [], left = recs.length;
        if (!left) return callback([]);

        recs.forEach(function (rec, i) {
            resolve(rec, function (res) {
                if (res) {
                    res.card.source = 'tmdb';
                    res.card.__resume = { season: res.season, episode: res.episode, percent: res.percent };
                    plan[res.card.id] = { season: res.season, episode: res.episode };
                    out[i] = res.card;
                }
                if (--left === 0) callback(out.filter(Boolean).slice(0, MAX_ITEMS));
            });
        });
    }

    /* ---------- ряд на главном экране ---------- */

    function addRow() {
        if (!Lampa.ContentRows || !Lampa.ContentRows.add) {
            console.log('[resume] ContentRows недоступен: нужна более новая Лампа');
            return;
        }

        Lampa.ContentRows.add({
            name: 'resume_row',
            title: ROW_TITLE,
            index: 0,
            screen: ['main'],
            call: function () {
                return function (call) {
                    build(function (results) {
                        if (!results.length) return call({ results: [] });
                        call({ title: ROW_TITLE, results: results, total_pages: 1, page: 1 });
                    });
                };
            }
        });
    }

    /* ---------- запуск по нажатию ---------- */

    var plan = {};           // id карточки -> {season, episode}, заполняется при сборке ряда
    var fromRow = false;     // последнее нажатие было в нашем ряду (по разметке)
    var openedId = null;     // id карточки, открытой из нашего ряда (по объекту)

    function log() {
        var a = ['[resume]'].concat([].slice.call(arguments));
        console.log.apply(console, a);
    }

    function inOurRow(el) {
        var line = $(el).closest('.items-line');
        return line.find('.items-line__title').first().text().indexOf(ROW_TITLE) >= 0;
    }

    // Нажатие на карточку: запоминаем, что оно из нашего ряда.
    // hover:focus / hover:enter в Лампе не всплывают, поэтому $(document).on(...)
    // их не видит. Ловим на фазе погружения.
    function watchClicks() {
        function handler(name) {
            return function (e) {
                var card = e.target && e.target.closest && e.target.closest('.card');
                if (!card) return;
                fromRow = inOurRow(card);
                if (name === 'enter') log('нажатие на карточку, из нашего ряда:', fromRow);
            };
        }
        document.addEventListener('hover:focus', handler('focus'), true);
        document.addEventListener('hover:enter', handler('enter'), true);

        // Карточка открывается с объектом из нашего ряда. На этапе init он ещё наш:
        // к событию full/complite Лампа заменяет Activity.active().card данными TMDB
        // и метка __resume теряется.
        Lampa.Listener.follow('activity', function (e) {
            if (e.type !== 'init' || e.component !== 'full' || !e.object) return;
            var card = e.object.card;
            openedId = card && card.__resume ? card.id : null;
        });
    }

    function textOf(el) { return $(el).text().replace(/\s+/g, ' ').trim(); }

    // найти кнопку «Онлайн» на карточке (плагины называют её по-разному).
    // Кнопку Shots пропускаем: у неё тоже есть класс view--online, но это не источник.
    function findOnlineButton(root) {
        var buttons = root.find('.full-start__button, .full-start-new__button, .selector')
            .filter('.selector')
            .not('.hide, .shots-view-button');

        var btn = buttons.filter('.lampac--button, .online--button, [class*="_online"]').eq(0);
        if (btn.length) return btn;

        btn = buttons.filter('.view--online').eq(0);
        if (btn.length) return btn;

        buttons.each(function () {
            var t = textOf(this).toLowerCase();
            if (/онлайн|online/.test(t)) { btn = $(this); return false; }
        });
        if (btn.length) return btn;

        return buttons.filter('.button--play').eq(0);
    }

    // карточка открылась -> жмём «Онлайн»
    function watchFull() {
        Lampa.Listener.follow('full', function (e) {
            if (e.type !== 'complite' || !e.data || !e.data.movie) return;

            var id = e.data.movie.id;
            var viaCard = openedId !== null && String(openedId) === String(id);
            log('открылась карточка', id, 'в плане:', !!plan[id], 'по объекту:', viaCard, 'по DOM:', fromRow);
            if (!plan[id] || !(viaCard || fromRow)) return;

            fromRow = false;
            openedId = null;
            pending = { id: id, season: plan[id].season, episode: plan[id].episode, tries: 0 };

            setTimeout(function () {
                var root = e.object.activity.render();
                var btn = findOnlineButton(root);
                log('кнопка «Онлайн» найдена:', btn.length);
                if (btn.length) btn.trigger('hover:enter');
                else {
                    Lampa.Noty.show('Не нашёл кнопку «Онлайн» на карточке');
                    pending = null;
                }
            }, 400);
        });
    }

    // Серия в списке: «S2 / Серия 5», «5 серия», «Серия 5», «Episode 5», «S02E05»
    function matchEpisode(text, season, episode) {
        var m = /S\s*(\d+)\s*[^\d]{0,15}?(\d+)/i.exec(text) || /S(\d+)E(\d+)/i.exec(text);
        if (m) return +m[1] === season && +m[2] === episode;

        // без сезона в названии (плагин показал только выбранный сезон)
        m = /(?:^|\D)(\d+)\s*(?:сери|ep)/i.exec(text) || /(?:сери[яи]|episode|эпизод)\s*(\d+)/i.exec(text);
        return !!m && +m[1] === episode;
    }

    // Ждём список источника/серий и нажимаем нужную.
    function pollEpisodes() {
        var lastComp = '';
        setInterval(function () {
            if (!pending) return;

            var act = Lampa.Activity.active();
            if (!act || act.component === 'full' || act.component === 'main') return;

            if (act.component !== lastComp) { lastComp = act.component; log('экран:', act.component); }

            if (++pending.tries > 80) {
                Lampa.Noty.show('Не удалось найти серию автоматически');
                log('таймаут');
                pending = null;
                return;
            }

            var root = act.activity.render();
            var items = root.find('.selector').filter(function () {
                var t = textOf(this);
                return t && t.length < 200 && !$(this).closest('.head, .menu, .navigation-bar').length;
            });
            if (!items.length) return;

            var p = pending, target = null;

            if (p.season) {
                items.each(function () {
                    if (matchEpisode(textOf(this), p.season, p.episode)) { target = this; return false; }
                });
                if (!target) {
                    if (p.tries === 20) log('серия не найдена среди:', items.map(function () { return textOf(this).slice(0, 40); }).get());
                    return;
                }
            } else {
                target = root.find('.video--stream, .videos__item, .online.selector').get(0);
                if (!target) return;
            }

            log('нажимаю:', textOf(target).slice(0, 60));
            pending = null;
            $(target).trigger('hover:enter');
        }, 500);
    }

    /* ---------- старт ---------- */

    function start() {
        addRow();
        watchClicks();
        watchFull();
        pollEpisodes();
    }

    if (window.appready) start();
    else Lampa.Listener.follow('app', function (e) { if (e.type === 'ready') start(); });
})();
