-- Six invented applicants. None of these people or companies are real.
-- The mix is deliberate: two clear fits, two that show none of the rules,
-- one borderline, one with gaps.

insert into applicant
  (id, full_name, email, company, role_title, company_revenue, website, linkedin_url, why_join, track_record, referral_source, status, submitted_at)
values
(
  'app-1001', 'Ravi Menon', 'ravi@kilnandcompany.example', 'Kiln & Company', 'Founder and CEO',
  '$3.2M last fiscal year', 'https://kilnandcompany.example', 'https://linkedin.example/in/ravi-menon-kiln',
  'We sell commercial ceramics kilns to studios and schools. I spend most weeks on the road and I want a faster way to meet other owners who have crossed $5M.',
  'Started Kiln & Company in 2017 out of a rented bay. 14 staff now. Revenue was $2.1M two years ago and $3.2M last year.',
  'Podcast', 'new', now() - interval '3 days'
),
(
  'app-1002', 'Ingrid Solberg', 'ingrid.solberg@northbeamfreight.example', 'Northbeam Freight', 'VP Operations',
  'About $40M annual revenue (company-wide)', 'https://northbeamfreight.example', 'https://linkedin.example/in/ingrid-solberg',
  'I run operations for a regional freight carrier. I want peers outside logistics who have dealt with scaling a 200-person floor.',
  'Eleven years at Northbeam, VP Operations since 2022. Before that, operations manager at a parcel carrier.',
  'Referred by a member', 'new', now() - interval '2 days'
),
(
  'app-1003', 'Tomasz Wieczorek', 'tomasz@lanternhq.example', 'Lantern HQ', 'Founder',
  'Roughly $200K so far, we launched in March', 'https://lanternhq.example', 'https://linkedin.example/in/tomasz-wieczorek',
  'Second company. I know what the next three years look like and I want to shortcut the introductions this time.',
  'Co-founded Brightdesk in 2014, a help desk tool for dental offices. Grew it to $12M ARR and 60 people before it was acquired in 2022. Lantern HQ is the new one.',
  'Newsletter', 'new', now() - interval '2 days'
),
(
  'app-1004', 'Marcus Bell', 'marcus@bellcreative.example', 'Bell Creative', 'Freelance brand consultant',
  '$180K', null, 'https://linkedin.example/in/marcus-bell-creative',
  'I work with a lot of founders and would love to be in the room with more of them. I think I could add value on the brand side.',
  'Eight years freelancing. Clients include several funded startups. No employees.',
  'Social media', 'new', now() - interval '1 day'
),
(
  'app-1005', 'Adaeze Okafor', 'adaeze@pallethub.example', 'PalletHub', 'Head of Growth',
  '$8.5M ARR, on pace for $10M run rate by Q2', 'https://pallethub.example', 'https://linkedin.example/in/adaeze-okafor',
  'I lead growth and report to the CEO. I want to meet operators who have taken a marketplace from $10M to $50M.',
  'Joined PalletHub as employee 9 in 2021. Built the growth team from zero to 12. Sit on the leadership team.',
  'Referred by a member', 'new', now() - interval '1 day'
),
(
  'app-1006', 'Lucia Fernandez', 'lucia.f@mailbox.example', 'LF Holdings', 'Owner',
  'Seven figures', null, null,
  'Looking to connect with serious people.',
  'Multiple businesses over the years.',
  null, 'new', now() - interval '6 hours'
);
