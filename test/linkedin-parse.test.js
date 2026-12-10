// Offline check of the LinkedIn card parser against markup shaped like the public guest endpoint.
const assert = require('assert');
const { parseCards } = require('../discover-linkedin');
const { scoreJob } = require('../lib/scoring');

const html = `
<li>
  <div class="base-card relative w-full hover:no-underline focus:no-underline base-card--link base-search-card base-search-card--link job-search-card"
       data-entity-urn="urn:li:jobPosting:4482816308" data-search-id="x" data-impression-id="y">
    <a class="base-card__full-link absolute top-0 right-0 bottom-0 left-0 p-0 z-[2]"
       href="https://www.linkedin.com/jobs/view/strategy-operations-lead-at-vinci-4482816308?position=1&amp;pageNum=0&amp;refId=abc&amp;trackingId=def">
      <span class="sr-only">Strategy &amp; Operations Lead</span>
    </a>
    <div class="base-search-card__info">
      <h3 class="base-search-card__title">Strategy &amp; Operations Lead</h3>
      <h4 class="base-search-card__subtitle"><a class="hidden-nested-link" href="https://www.linkedin.com/company/vinci">Vinci</a></h4>
      <div class="base-search-card__metadata">
        <span class="job-search-card__location">Palo Alto, CA</span>
        <time class="job-search-card__listdate--new" datetime="2026-12-09">1 day ago</time>
      </div>
    </div>
  </div>
</li>
<li>
  <div class="base-card base-search-card job-search-card" data-entity-urn="urn:li:jobPosting:4495888535">
    <a class="base-card__full-link" href="https://www.linkedin.com/jobs/view/chief-of-staff-at-indigo-4495888535?position=2"><span class="sr-only">Chief of Staff</span></a>
    <h3 class="base-search-card__title">
      Chief of Staff
    </h3>
    <h4 class="base-search-card__subtitle">
      <a class="hidden-nested-link">Indigo</a>
    </h4>
    <span class="job-search-card__location">San Francisco, CA</span>
    <time class="job-search-card__listdate" datetime="2026-12-08">2 days ago</time>
  </div>
</li>
<li><div class="something-else">not a job</div></li>`;

const cards = parseCards(html);
assert.strictEqual(cards.length, 2);
assert.deepStrictEqual(cards[0], { id: '4482816308', title: 'Strategy & Operations Lead', company: 'Vinci', location: 'Palo Alto, CA', posted: '2026-12-09', url: 'https://www.linkedin.com/jobs/view/4482816308' });
assert.strictEqual(cards[1].company, 'Indigo');
assert.strictEqual(cards[1].title, 'Chief of Staff');
assert.strictEqual(parseCards('').length, 0);

for (const [t, c, l] of [['Strategy & Operations Lead','Vinci','Palo Alto, CA'], ['Senior Manager, GTM Operations','Absorb','United States'], ['Growth Strategy & Operations Lead','Scale','San Francisco Bay Area']]) {
  const s = scoreJob({ title: t, department: '', description: '', location: l, company: c }, { strict: true });
  console.log(`score ${s}  ${c} | ${t} | ${l}`);
}
console.log('parser ok');
const s2 = scoreJob({ title: 'Senior Manager, GTM Operations', department: '', description: '', location: 'United States (Remote)', company: 'Absorb' }, { strict: true });
console.log('remote-tagged score', s2);
assert(s2 > 0);
