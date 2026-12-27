/* Fictional browser-only sandbox. No sandbox request is sent to the backend. */
(() => {
  const mode = new URLSearchParams(location.search);
  const cfg = (typeof window === 'object' && window.PIPlannerConfig) || {};
  const sandboxOnly = cfg.sandboxOnly !== false;
  if (!sandboxOnly && mode.get('sandbox') !== '1' && mode.get('demo') !== '1') return;
  const teamPrefix = cfg.teamPrefix ?? 'team-';
  const jiraBase = String(cfg.jiraBaseUrl || 'https://jira.example.com').replace(/\/+$/, '');
  const defaultCustomer = cfg.defaultCustomer || 'ACME';
  const secondaryBasket = cfg.secondaryBasket || '2604';
  const SANDBOX_USER_KEY = 'pi-planner-sandbox-user';
  const normUser = u => String(u || '').trim().toLowerCase().replace(/[._-]+/g, '.');
  const stripTeamPrefix = value => {
    const raw = String(value || '').trim();
    return teamPrefix && raw.toLowerCase().startsWith(teamPrefix.toLowerCase()) ? raw.slice(teamPrefix.length) : raw;
  };

  // Browser preferences (columns, Bug mode, sidebar, Performance mode, last team, the batch draft) are kept apart from
  // the real planner's: sandbox pages read and write their own "sandbox:" copies, so trying something here never
  // changes the real planner. The sandbox's own data is kept under SANDBOX_STATE (see "One sandbox per browser").
  const browserStorage=(()=>{try{return window.localStorage||null;}catch{return null;}})();
  const PREFERENCE='sandbox:';
  const preferenceKeys=()=>{const keys=[];for(let i=0;i<browserStorage.length;i++){const key=browserStorage.key(i);if(key?.startsWith(PREFERENCE))keys.push(key);}return keys;};
  const preferences=browserStorage&&{
    get length(){return preferenceKeys().length;},
    key:i=>preferenceKeys()[i]?.slice(PREFERENCE.length)??null,
    getItem:key=>browserStorage.getItem(PREFERENCE+key),
    setItem:(key,value)=>browserStorage.setItem(PREFERENCE+key,String(value)),
    removeItem:key=>browserStorage.removeItem(PREFERENCE+key),
    clear:()=>preferenceKeys().forEach(key=>browserStorage.removeItem(key)),
  };
  if(preferences)try{Object.defineProperty(window,'localStorage',{configurable:true,get:()=>preferences});}catch{/* keep the browser's */}

  const people = {
    alex: ['alex.morgan', 'Alex Morgan'], jordan: ['jordan.lee', 'Jordan Lee'],
    sam: ['sam.taylor', 'Sam Taylor'], maya: ['maya.patel', 'Maya Patel'],
    liam: ['liam.chen', 'Liam Chen'], nina: ['nina.brooks', 'Nina Brooks'],
  };
  // Change titles are Persian like the story summaries; a story's own changeSummary still wins.
  const changeTitles = {
    'DEMO-100': 'حساب‌های مشتری', 'DEMO-200': 'اعلان‌ها', 'DEMO-300': 'سوابق ممیزی',
    'PAY-100': 'پرداخت‌ها', 'PAY-200': 'تسویه', 'PAY-300': 'تطبیق حساب‌ها',
    'MOB-100': 'اپلیکیشن موبایل', 'MOB-200': 'اعلان‌های موبایل',
  };
  // Sample stories are shaped like Jira imports (jira_client.py): Source Jira, Analysis and Test stages from the default
  // stage rules, Priority and Basket Label. Like an import, they carry no Planning Locked unless a planner set it.
  const basketLabels={'2603':'2603 (ASSET-1001)','2604':'2604 (ASSET-1002)'};
  const story = (key, summary, service, effort, sprint, status, skill, person, predecessor = '', successor = '', options = {}) => {
    const change = options.change || `${key.split('-')[0]}-${Math.floor(Number(key.split('-')[1]) / 100) * 100}`;
    const basket = options.basket || '2603', at = offset => {
      let n = sprint + offset; if (n === 0 && basket === '2603') n = 1;
      return sprint && n >= 1 && n <= 8 ? `${basket}-${String(n).padStart(2, '0')}` : '';
    };
    return {
      'Issue Key': key, 'Issue Type': 'Story', Summary: summary, 'Business Service': service, 'Dev Time': effort,
      'Analysis Stage': at(-1), 'Dev Stage': sprint ? at(0) : '', 'Test Stage': at(1),
      'Sprint IDs': sprint ? [Number(basket)*100+sprint] : [],
      Status: status, Labels: [skill], Priority: options.priority || 'Medium', Team: options.team || 'Framework', Basket: basket,
      // Jira's Related Teams when a story is shared with analysis, test or other development teams.
      ...(options.teams ? {Teams: [...options.teams]} : {}),
      ...(options.relatedTeams ? {'Related Teams': [...options.relatedTeams]} : {}),
      'Basket Label': basketLabels[basket], Change: change,
      'Change Summary': options.changeSummary || changeTitles[change] || service, 'Change BacklogRank': options.rank ?? 1,
      Assignee: people[person][1], 'Assignee ID': people[person][0], Predecessor: predecessor,
      Successor: successor, Relates: Object.keys(options.links || {}).join(' '),
      'Relates Links': Object.entries(options.links || {}).map(([k, words]) => k + '=' + words).join('; '), Source: 'Jira', ...(options.locked ? {'Planning Locked': true} : {}), 'Reopen Count': options.reopens || 0,
      // "No Need" is the option the stage rules name for stories without UX or without analysis (stage-plan-rules.js).
      'UI UX Requirement': skill === 'dotnet' ? 'Needed' : 'No Need', 'UI UX Time': skill === 'dotnet' && effort ? String(effort / 4) : '',
      'Analysis Time': effort ? String(Math.max(1, Math.round(effort / 5))) : '', 'Test Time': effort ? String(Math.max(1, Math.round(effort / 4))) : '',
      'Analysis Level': effort ? (effort > 40 ? 'Detailed' : 'Basic') : 'No Need', 'Root Cause Description': '', 'Root Cause Description': '',
      // The Description column is the planner's own local note (story_descriptions), empty until someone writes one.
      Description: options.note || '',
    };
  };
  // Jira's own description of a sample issue, shown on the story page and in the preview; it is not the planner's note.
  const jiraDescription=item=>`${item.Summary}، بخشی از تغییر ${item.Change} (${item['Change Summary']}).\n\n`
    +`*محدوده:* سرویس ${item['Business Service']}، تیم ${teamPrefix}${item.Team}.\n\n_این مسئله نمونه است و فقط در محیط آزمایشی وجود دارد._`;

  const stories = [
    story('DEMO-101', 'تعریف رابط برنامه‌نویسی حساب مشتری', 'Customer accounts', 24, 1, 'Closed', 'java', 'alex', '', 'DEMO-102 DEMO-103', {change:'DEMO-100',rank:1,relatedTeams:[`${teamPrefix}A-Platform`,`${teamPrefix}Framework`,`${teamPrefix}PlatformTest`]}),
    story('DEMO-102', 'پیاده‌سازی سرویس نمای کلی حساب', 'Customer accounts', 40, 2, 'In Progress', 'java', 'alex', 'DEMO-101', 'DEMO-104', {note:'باید قبل از شروع DEMO-104 آماده شود؛ تیم داشبورد منتظر است.',change:'DEMO-100',priority:'High',rank:1,teams:['Framework','PlatformTest','A-Platform']}),
    story('DEMO-103', 'نمایش اطلاعات حساب مشتری', 'Customer accounts', 32, 2, 'Ready to Test', 'dotnet', 'sam', 'DEMO-101', 'DEMO-104', {change:'DEMO-100',rank:1,reopens:1,links:{'DEMO-302':'relates to'}}),
    story('DEMO-104', 'اتصال جزئیات حساب به داشبورد', 'Customer accounts', 48, 3, 'Open', 'dotnet', 'sam', 'DEMO-102 DEMO-103', 'DEMO-105', {change:'DEMO-100',rank:1,links:{'DEMO-202':'blocks'},teams:['Framework','PlatformTest','A-Platform']}),
    story('DEMO-105', 'افزودن فیلترهای فعالیت حساب', 'Customer accounts', 24, 4, 'Open', 'java', 'jordan', 'DEMO-104', '', {change:'DEMO-100',rank:1,teams:['Framework','PlatformTest','A-Platform']}),
    story('DEMO-201', 'ایجاد تنظیمات اعلان‌ها', 'Notifications', 16, 1, 'Cancelled', 'java', 'jordan', '', 'DEMO-202', {change:'DEMO-200',rank:2}),
    story('DEMO-202', 'ارسال هشدارهای حساب', 'Notifications', 40, 3, 'Reopen', 'java', 'alex', 'DEMO-201', 'DEMO-203', {note:'سه بار باز شده است. قبل از برنامه‌ریزی دوباره با تیم تست هماهنگ شود.',change:'DEMO-200',priority:'Highest',rank:2,reopens:3,links:{'DEMO-104':'is blocked by'}}),
    story('DEMO-203', 'افزودن تاریخچه اعلان‌ها', 'Notifications', 24, 4, 'Reopen', 'dotnet', 'sam', 'DEMO-202', '', {change:'DEMO-200',rank:2,reopens:1}),
    story('DEMO-301', 'تعریف رویدادهای ممیزی', 'Audit trail', 32, 2, 'Ready to Implement', 'java', 'jordan', '', 'DEMO-302', {change:'DEMO-300',rank:3,links:{'DEMO-401':'is cloned by'}}),
    story('DEMO-302', 'ساخت صفحه جست‌وجوی ممیزی', 'Audit trail', 40, 1, 'Open', 'dotnet', 'sam', 'DEMO-301', 'DEMO-303', {change:'DEMO-300',rank:3,links:{'DEMO-103':'relates to'},teams:['Framework','ApiGateway']}),
    story('DEMO-303', 'خروجی گرفتن از گزارش‌های ممیزی', 'Audit trail', 16, 2, 'Open', 'java', 'alex', 'DEMO-302', '', {change:'DEMO-300',priority:'Low',rank:3}),
    story('DEMO-401', 'بررسی پایان زمان نشست قدیمی', 'Session reliability', null, 2, 'Open', 'java', 'maya', '', 'DEMO-402', {change:'DEMO-400',rank:4,changeSummary:'کارهای بدون برآورد',links:{'DEMO-301':'clones'}}),
    story('DEMO-402', 'فعال نگه‌داشتن نشست‌های جیرا', 'Session reliability', 56, 2, 'Reopen', 'java', 'maya', 'DEMO-401', '', {change:'DEMO-400',rank:4,changeSummary:'کارهای بدون برآورد'}),
    story('DEMO-501', 'بررسی اولیه فرایند جدید گزارش‌گیری', 'Reporting', null, 0, 'Open', 'dotnet', 'nina', '', '', {change:'DEMO-500',rank:5,changeSummary:'کارهای برنامه‌ریزی‌نشده و بدون برآورد'}),
    story('PAY-101', 'توافق بر قرارداد مجوز پرداخت', 'Payments', 32, 1, 'Closed', 'java', 'liam', '', 'PAY-102', {team:'Payments',change:'PAY-100',rank:1}),
    story('PAY-102', 'پیاده‌سازی مجوز پرداخت', 'Payments', 72, 2, 'In Progress', 'java', 'liam', 'PAY-101', 'PAY-103', {team:'Payments',change:'PAY-100',priority:'High',rank:1}),
    story('PAY-103', 'افزودن تلاش مجدد برای صدور مجوز', 'Payments', 64, 2, 'Reopen', 'java', 'maya', 'PAY-102', 'PAY-104', {note:'ظرفیت پرداخت در این بسکت کم است. اگر لازم شد به 2603-03 منتقل شود.',team:'Payments',change:'PAY-100',rank:1}),
    story('PAY-104', 'نمایش شاخص‌های مجوز پرداخت', 'Payments', 48, 3, 'Reopen', 'dotnet', 'nina', 'PAY-103', '', {team:'Payments',change:'PAY-100',rank:1}),
    story('PAY-201', 'طراحی گزارش تسویه', 'Settlement', 40, 1, 'Ready to Test', 'dotnet', 'nina', '', 'PAY-202', {team:'Payments',change:'PAY-200',rank:2}),
    story('PAY-202', 'تولید گزارش تسویه', 'Settlement', 80, 1, 'Reopen', 'dotnet', 'sam', 'PAY-201', '', {team:'Payments',change:'PAY-200',priority:'High',rank:2}),
    story('PAY-301', 'مستندسازی مغایرت‌های تطبیق', 'Reconciliation', null, 0, 'Reopen', 'java', 'jordan', '', '', {team:'Payments',change:'PAY-300',rank:3}),
    story('MOB-101', 'ایجاد پوسته حساب موبایل', 'Mobile app', 24, 1, 'Closed', 'java', 'maya', '', 'MOB-102', {team:'MobileApp',basket:'2604',change:'MOB-100',rank:1}),
    story('MOB-102', 'افزودن ورود بیومتریک', 'Mobile app', 40, 2, 'In Progress', 'java', 'maya', 'MOB-101', 'MOB-103', {team:'MobileApp',basket:'2604',change:'MOB-100',rank:1}),
    story('MOB-103', 'ساخت بررسی‌های اعتماد دستگاه', 'Mobile app', 32, 3, 'Open', 'dotnet', 'nina', 'MOB-102', 'MOB-104', {team:'MobileApp',basket:'2604',change:'MOB-100',rank:1}),
    story('MOB-104', 'انتشار فرایند حساب موبایل', 'Mobile app', 56, 6, 'Open', 'java', 'liam', 'MOB-103', '', {team:'MobileApp',basket:'2604',change:'MOB-100',priority:'Low',rank:1,locked:true}),
    story('MOB-201', 'بررسی اعلان‌های آفلاین', 'Mobile notifications', null, 0, 'Open', 'dotnet', 'nina', '', '', {team:'MobileApp',basket:'2604',change:'MOB-200',rank:2}),
    // Teams that plan together (BackOffice, WebPortal, ApiGateway, MobileApp) share Changes, so full view shows
    // each other's stories, which they can edit. PAY-150 is under the same Change but outside the group: read-only there.
    story('MBO-101', 'طراحی صفحه ورود جدید پنل مدیریت', 'Channel sign-in', 24, 1, 'In Progress', 'dotnet', 'sam', '', 'MBO-102', {team:'BackOffice',change:'CHN-100',rank:1,changeSummary:'یکپارچه‌سازی ورود در کانال‌های دیجیتال'}),
    story('MBO-102', 'اتصال ورود پنل مدیریت به سرویس احراز هویت', 'Channel sign-in', 32, 2, 'Open', 'java', 'alex', 'MBO-101', '', {team:'BackOffice',change:'CHN-100',rank:1,changeSummary:'یکپارچه‌سازی ورود در کانال‌های دیجیتال'}),
    story('IB-101', 'پیاده‌سازی ورود یکپارچه در پورتال وب', 'Channel sign-in', 40, 2, 'In Progress', 'java', 'jordan', '', 'IB-102', {team:'WebPortal',change:'CHN-100',priority:'High',rank:1,changeSummary:'یکپارچه‌سازی ورود در کانال‌های دیجیتال'}),
    story('IB-102', 'نمایش خطاهای ورود در پورتال وب', 'Channel sign-in', 16, 3, 'Open', 'dotnet', 'nina', 'IB-101', '', {team:'WebPortal',change:'CHN-100',rank:1,changeSummary:'یکپارچه‌سازی ورود در کانال‌های دیجیتال'}),
    story('CHM-101', 'سرویس مشترک نشست در درگاه سرویس', 'Channel sign-in', 32, 1, 'Ready to Test', 'java', 'liam', '', '', {team:'ApiGateway',change:'CHN-100',rank:1,changeSummary:'یکپارچه‌سازی ورود در کانال‌های دیجیتال'}),
    story('MB-101', 'ورود یکپارچه در اپلیکیشن موبایل', 'Channel sign-in', 24, 3, 'Open', 'java', 'maya', '', '', {team:'MobileApp',change:'CHN-100',rank:1,changeSummary:'یکپارچه‌سازی ورود در کانال‌های دیجیتال'}),
    story('PAY-150', 'ثبت رخداد ورود در سامانه پرداخت', 'Channel sign-in', 8, 5, 'Open', 'java', 'liam', '', '', {team:'Payments',change:'CHN-100',rank:1,changeSummary:'یکپارچه‌سازی ورود در کانال‌های دیجیتال'}),
    story('MBO-201', 'گزارش تراکنش‌های کانال در پنل مدیریت', 'Channel reports', 40, 4, 'Open', 'dotnet', 'sam', '', '', {team:'BackOffice',change:'CHN-200',priority:'Low',rank:2,changeSummary:'گزارش تراکنش‌های کانال‌ها'}),
    story('IB-201', 'خروجی گزارش تراکنش در پورتال وب', 'Channel reports', 24, 4, 'Open', 'java', 'jordan', '', '', {team:'WebPortal',change:'CHN-200',rank:2,changeSummary:'گزارش تراکنش‌های کانال‌ها'}),
  ];
  const sharedTeams=Array.isArray(cfg.sharedStageTeams)&&cfg.sharedStageTeams.length?[...cfg.sharedStageTeams]:['BackOffice','WebPortal','ApiGateway','MobileApp'];
  // Suggestion mode's related-team grid (suggestion-team-grid.js): PlatformTest tests and A-Platform analyses Framework stories, and
  // ApiGateway shares one development story. PlatformTest also tests two Payments stories that only arrive with the whole-basket
  // fetch (/api/jira/refresh-all-teams), like stories of a team nobody has refreshed yet.
  const gridTeams=['PlatformTest','A-Platform','A-Payments','PaymentsTest','Analytics','DataTest'];
  const heldBasketStories=[
    story('PAY-401', 'آزمون یکپارچه مجوز پرداخت', 'Payments', 48, 2, 'Open', 'java', 'liam', '', '', {team:'Payments',change:'PAY-400',rank:4,changeSummary:'آزمون‌های پرداخت',teams:['Payments','PlatformTest']}),
    story('PAY-402', 'آزمون بازپرداخت در تسویه', 'Settlement', 32, 3, 'Open', 'dotnet', 'nina', '', '', {team:'Payments',change:'PAY-400',rank:4,changeSummary:'آزمون‌های پرداخت',teams:['Payments','PlatformTest']}),
  ];

  const snapshot = (team, basket, resourceKey, tsrCapacity, members, warnings = []) => {
    const totalPlannable=members.reduce((n,p)=>n+p[2],0);
    return {team,basket,resourceKey,tsrCapacity,totalPlannable,
      people:members.map(([id,name,plannable,technology],i)=>({id,name,resourceKey:`RES-${basket}-${i+1}`,plannable,
        skill:[technology==='dotnet'?'.NET':'Java'],technology,basketHours:tsrCapacity*plannable/totalPlannable})),
      warnings,importedAt:'Today · fictional demo data'};
  };
  const frameworkSnapshot=snapshot('Framework','2603','RES-2603-FW',560,[
    [...people.alex,1,'java'],[...people.jordan,.8,'java'],[...people.sam,1,'dotnet'],[...people.maya,.6,'java'],[...people.nina,.5,'dotnet']]);
  const paymentsSnapshot=snapshot('Payments','2603','RES-2603-PAY',240,[
    [...people.liam,1,'java'],[...people.maya,.75,'java'],[...people.nina,.5,'dotnet']],['Capacity is intentionally tight in this demo scenario.']);
  const mobileSnapshot=snapshot('MobileApp','2604','RES-2604-MOB',320,[
    [...people.maya,1,'java'],[...people.liam,.75,'java'],[...people.nina,.75,'dotnet']],['Stages 2604-07 and 2604-08 have no confirmed working-day allocation.']);
  // A basket's capacity settings as resource_capacity.load returns them: the Team issues found in Jira are in use.
  const resourceState=(basket,stageDays,teams)=>{
    const keys=Object.fromEntries(Object.entries(teams).map(([team,snap])=>[team,snap.resourceKey]));
    return {config:{enabled:true,basket,objectKey:basketLabels[basket].slice(basket.length+2,-1),devWorkDays:56,testWorkDays:basket==='2603'?57:56,workingHour:6,stageDays,testStageDays:basket==='2603'?[0,10,10,10,9,9,9,0]:[...stageDays],
      resourceKeys:keys,presetResourceKeys:{},jiraResourceKeys:{...keys},manualResourceKeys:{},presetVersion:1},teams};
  };
  const sharedSnapshots=Object.fromEntries([['BackOffice',[people.sam,people.alex]],['WebPortal',[people.jordan,people.nina]],
    ['ApiGateway',[people.liam,people.maya]],['MobileApp',[people.maya,people.nina]]]
    .map(([team,members])=>[team,snapshot(team,'2603','RES-2603-'+team,272,members.map((p,i)=>[...p,1,i?'dotnet':'java']))]));
  const gridSnapshots={
    PlatformTest:snapshot('PlatformTest','2603','RES-2603-PTEST',200,[[...people.jordan,1,'java'],[...people.nina,1,'dotnet']]),
    'A-Platform':snapshot('A-Platform','2603','RES-2603-APLAT',120,[[...people.maya,1,'java']]),
    'A-Payments':snapshot('A-Payments','2603','RES-2603-APAY',160,[[...people.liam,1,'java'],[...people.maya,.5,'java']]),
    PaymentsTest:snapshot('PaymentsTest','2603','RES-2603-PAYT',180,[[...people.nina,1,'dotnet'],[...people.sam,.5,'dotnet']]),
    Analytics:snapshot('Analytics','2603','RES-2603-ANL',220,[[...people.alex,1,'java'],[...people.liam,.75,'java']]),
    DataTest:snapshot('DataTest','2603','RES-2603-DTST',140,[[...people.jordan,1,'java'],[...people.maya,.5,'dotnet']]),
  };
  // Full view starts on, so the shared teams' stories show under their Changes; Settings can turn it off.
  const sample={teams:['Framework','A-Platform','PlatformTest','Payments','A-Payments','PaymentsTest','WebPortal','MobileApp','ApiGateway','BackOffice','Analytics','DataTest'],stories,dependencies:[],fullView:true,sharedStageTeams:sharedTeams,
    // The catalog's team types (team_scope.TEAM_GROUPS); a team not listed is a Development team.
    teamGroups:{PlatformTest:'Test',PaymentsTest:'Test',DataTest:'Test','A-Platform':'Analysis','A-Payments':'Analysis'},
    // Delivery lines for grouping team pickers (team_scope.TEAM_LINES).
    lineOrder:Array.isArray(cfg.lineOrder)&&cfg.lineOrder.length?[...cfg.lineOrder]:['Platform','Payments','Channels','Data'],
    teamLines:{Framework:'Platform','A-Platform':'Platform',PlatformTest:'Platform',Payments:'Payments','A-Payments':'Payments',PaymentsTest:'Payments',WebPortal:'Channels',MobileApp:'Channels',ApiGateway:'Channels',BackOffice:'Channels',Analytics:'Data',DataTest:'Data'},
    // Stage suggestion settings: nothing saved means the defaults (stage-plan-input.js completes them).
    stagePlanSettings:{settings:null,updatedAt:null,updatedBy:null},
    // Ranges frozen per basket (stage_plan_settings.read_ranges): none, so the ranges are calculated from the stories.
    stagePlanRanges:{},
    resources:{
    '2603':resourceState('2603',[8,10,9,8,7,6,0,0],{Framework:frameworkSnapshot,Payments:paymentsSnapshot,...sharedSnapshots,...gridSnapshots}),
    '2604':resourceState('2604',[9,9,8,8,7,7,null,null],{MobileApp:mobileSnapshot})}};

  const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
  // Fictional Bug mode data: chains, a real cycle, a relates-to pair, a bug under two stories,
  // a closed bug with an open bug below it, an unavailable bug, and unlinked team bugs.
  const savedBugs=new Map();
  // 'Team|Basket' -> when its last Refresh Jira finished (jira_routes.remember_refresh): the header's "Jira data from".
  const refreshedAt=new Map();
  // Severity drives the story situations: DEMO-202 (Reopen) has only a minor bug, DEMO-203 (Reopen) an open blocker.
  const sampleSeverity={'DBUG-41':'Minor','DBUG-42':'Major','DBUG-11':'Major','DBUG-12':'Minor','DBUG-15':'Critical','DBUG-16':'Minor','DBUG-21':'Minor','DBUG-22':'Major','DBUG-23':'Blocker',
    'DBUG-31':'Minor','DBUG-32':'Critical','DBUG-33':'Minor'};
  const sampleBug=(key,summary,status,category,priority,priorityId,person,reopenCount=0)=>({key,summary,status,statusCategory:category,priority,priorityId,
    assignee:people[person][1],team:`${teamPrefix}Framework`,environment:'2603 (ASSET-1001)',reopenCount,severity:sampleSeverity[key]||''});
  const sampleBugSnapshot=()=>({
    bugs:Object.fromEntries([
      sampleBug('DBUG-11','Retry loop never stops after a timeout','In Progress','indeterminate','High',2,'maya',2),
      sampleBug('DBUG-12','Account overview shows a stale balance','Closed','done','Medium',3,'alex'),
      sampleBug('DBUG-15','Timeout value ignored by the gateway client','Open','new','Highest',1,'liam'),
      sampleBug('DBUG-16','Gateway logs miss the correlation id','Open','new','Low',4,'nina'),
      sampleBug('DBUG-21','Alert sent twice for the same event','Open','new','Medium',3,'jordan'),
      sampleBug('DBUG-22','History page crashes on an empty list','Resolved','done','High',2,'sam'),
      sampleBug('DBUG-23','Empty-list API returns 500','Open','new','High',2,'sam'),
      sampleBug('DBUG-31','Login banner overlaps the header on small screens','Open','new','Medium',3,'nina',1),
      sampleBug('DBUG-32','Audit log misses the user id','In Progress','indeterminate','Highest',1,'liam'),
      sampleBug('DBUG-33','Typo in the account settings label','Closed','done','Low',4,'alex'),
      sampleBug('DBUG-41','Payment retry ignores the shared timeout setting','Open','new','Medium',3,'jordan'),
      sampleBug('DBUG-42','Shared sign-in token expires too early','In Progress','indeterminate','High',2,'maya'),
      {key:'DBUG-40',summary:'',status:'',statusCategory:'',priority:'',priorityId:null,assignee:'',team:'',environment:'',
        unavailable:true,warning:'Not returned by Jira: unavailable or not permitted.'},
    ].map(item=>[item.key,item])),
    edges:[['DEMO-102','DBUG-11','is blocked by'],['DEMO-102','DBUG-12','relates to'],['DEMO-104','DBUG-11','relates to'],
      ['DBUG-11','DBUG-15','is blocked by'],['DBUG-15','DBUG-11','is blocked by'],['DBUG-11','DBUG-16','relates to'],['DBUG-16','DBUG-11','relates to'],
      ['DEMO-202','DBUG-21','relates to'],['DEMO-203','DBUG-22','is blocked by'],['DBUG-22','DBUG-23','is blocked by'],['DEMO-105','DBUG-40','is blocked by']]
      .map(([from,to,relation])=>({from,to,relation})),
    other:['DBUG-31','DBUG-32','DBUG-33'],basketField:'Defected Release',severityField:'Severity',
    // Reopen counts of the team's Stories, as the bug refresh returns them (the Stories view shows none).
    storyReopens:{'DEMO-102':0,'DEMO-103':1,'DEMO-104':0,'DEMO-105':0,'DEMO-202':3,'DEMO-203':1},
    underOthers:[{story:'IB-101',bug:'DBUG-42',relation:'is blocked by'},{story:'PAY-102',bug:'DBUG-41',relation:'relates to'}],
    otherStories:Object.fromEntries(['IB-101','PAY-102'].map(key=>{const issue=jiraIssues.get(key),item=findStory(key);
      return [key,{key,summary:issue.Summary,status:issue.Status,statusCategory:statusCategory(issue.Status),team:`${teamPrefix}${item.Team}`}];})),
    warnings:['DBUG-40: Not returned by Jira: unavailable or not permitted.'],
  });
  const emptyBugSnapshot=()=>({bugs:{},edges:[],other:[],underOthers:[],basketField:'Defected Release',severityField:'Severity',otherStories:{},warnings:[]});
  function bugScope(team,basket){
    basket=String(basket||'');
    if(!sample.teams.includes(team)||!/^\d+$/.test(basket))throw new Refusal('Select a team and basket before loading bugs.');
    return [team,basket];
  }
  // CTO Approval: sample stories as Jira returns them, plus two not yet in any basket (to try ورود).
  const approvalCustomers={'DEMO-100':defaultCustomer,'DEMO-200':defaultCustomer,'DEMO-300':'Sample Org','DEMO-400':defaultCustomer,'DEMO-500':'Sample Org','DEMO-600':'Sample Org',
    'PAY-100':defaultCustomer,'PAY-200':'Sample Org','PAY-300':defaultCustomer,'MOB-100':'Sample Org','MOB-200':defaultCustomer};
  const backlogStories=[
    story('DEMO-601','افزودن گزارش تراکنش‌های روزانه','Customer accounts',32,0,'Open','java','jordan','','',{change:'DEMO-600',changeSummary:'بهبود گزارش‌ها و پیام‌های مشتری'}),
    story('DEMO-602','بهبود پیام‌های خطای ورود','Notifications',16,0,'Open','dotnet','sam','','',{change:'DEMO-600',changeSummary:'بهبود گزارش‌ها و پیام‌های مشتری'}),
    // The keys in the Add stories placeholder, so pasting the example works in the sandbox.
    story('DEV-12345','نمایش وضعیت پرداخت در داشبورد مشتری','Customer accounts',24,0,'Open','java','jordan','','',{change:'DEMO-600',changeSummary:'بهبود گزارش‌ها و پیام‌های مشتری'}),
    story('DEV-12346','ارسال اعلان پایان اعتبار حساب','Notifications',12,0,'Open','dotnet','sam','','',{change:'DEMO-600',changeSummary:'بهبود گزارش‌ها و پیام‌های مشتری'})]
    .map(item=>({...item,Basket:'',Description:jiraDescription(item)}));  // read from Jira only, so Description is Jira's
  // cto_approval.clean_keys: trimmed, upper-cased, de-duplicated issue keys.
  function cleanKeys(raw){
    if(!Array.isArray(raw)||!raw.length)throw jiraFail('Enter at least one issue key.');
    const keys=[...new Set(raw.map(k=>String(k).trim().toUpperCase()).filter(Boolean))];
    if(!keys.length)throw jiraFail('Enter at least one issue key.');
    if(keys.length>100)throw jiraFail('Add at most 100 issue keys at a time.');
    const wrong=keys.filter(k=>!STORY_KEY.test(k));
    if(wrong.length)throw jiraFail('Not an issue key: '+wrong.slice(0,5).join(', ')+'.');
    return keys;
  }
  function sandboxApproval(raw){
    return {warnings:[],issues:cleanKeys(raw).map(key=>{
      // Read from Jira, so a stage draft not yet applied does not show here.
      const item=imported.has(key)?fromJira(key):backlogStories.find(s=>s['Issue Key']===key);
      if(!item)return {key,error:'Not found in Jira, or you don’t have permission to see it. (Sandbox: try DEV-12345, DEV-12346, DEMO-601 or DEMO-602 to enter, DEMO-105 to leave.)'};
      return {key,summary:item.Summary,devTime:item['Dev Time'],devStage:item['Dev Stage'],basket:item.Basket,team:item.Team,
        change:item.Change,changeSummary:item['Change Summary'],customer:approvalCustomers[item.Change]||defaultCustomer};
    })};
  }
  // Batch issue creator: a fictional Jira that "creates" CHG-9… / DEV-9… keys in this tab only.
  // A summary containing "fail" is rejected, to show the retry flow.
  const cmdb=(label,key)=>({label,key});
  const batchOptions={
    change:{fields:{Summary:{id:'summary',kind:'text',required:true,array:false,options:[]},
      Customer:{id:'customfield_10116',kind:'cmdb',required:true,array:false,options:[]},
      'Business Service':{id:'customfield_10103',kind:'cmdb',required:true,array:false,options:[]},
      Assignee:{id:'assignee',kind:'user',required:true,array:false,options:[]},
      'Primary Customer':{id:'customfield_10133',kind:'option',required:true,array:false,options:[{id:'21',label:'Primary'},{id:'22',label:'Secondary'}]},
      'Change Type':{id:'customfield_10134',kind:'option',required:true,array:false,options:[{id:'31',label:'Normal'},{id:'32',label:'Standard'},{id:'33',label:'R&D'},{id:'34',label:'V&V'}]}},problems:[]},
    story:{fields:{Summary:{id:'summary',kind:'text',required:true,array:false,options:[]},
      Description:{id:'description',kind:'longtext',required:false,array:false,options:[],after:false},
      'Business Service':{id:'customfield_10103',kind:'cmdb',required:true,array:false,options:[]},
      Reporter:{id:'reporter',kind:'user',required:true,array:false,options:[]},
      'Dev Time':{id:'customfield_10104',kind:'number',required:false,array:false,options:[],after:false},
      Candidate:{id:'customfield_10117',kind:'option',required:false,array:false,options:[{id:'51',label:'Yes'},{id:'52',label:'No'}],yes:{id:'51',label:'Yes'},no:{id:'52',label:'No'},after:false}},problems:[]},
    user:{name:'sandbox-user',displayName:'Sandbox User'},parentLink:{id:'10600',name:'Parent-Child',inward:'child',outward:'parent'},
    linkTypes:[{id:'10000',name:'Blocks',inward:'is blocked by',outward:'blocks'},{id:'10003',name:'Relates',inward:'relates to',outward:'relates to'},
      {id:'10200',name:'Dependency',inward:'is predecessor of',outward:'depends on'}],
    defaults:{Customer:defaultCustomer,Assignee:'APM','Primary Customer':'Primary','Change Type':'Normal'},projects:{change:'CHG',story:'DEV'},
    known:{Customer:[cmdb('Sample Org','ASSET-7002'),cmdb(defaultCustomer,'ASSET-7001')],
      'Change Business Service':[cmdb('Customer accounts','ASSET-8101'),cmdb('Notifications','ASSET-8102'),cmdb('Payments','ASSET-8103')],
      'Story Business Service':[cmdb('Audit trail','ASSET-8104'),cmdb('Customer accounts','ASSET-8101'),cmdb('Notifications','ASSET-8102'),cmdb('Payments','ASSET-8103')]},
    warnings:[]};
  const batches=new Map();let issueCounter=900100;
  const linkKey=(row,l)=>`${row}|${l.typeId}|${String(l.wording).toLowerCase()}|${l.target}`;
  async function sandboxBatch(url,method,body){
    const path=url.pathname;
    if(method==='POST'&&path==='/api/jira/batch/options')return json({...batchOptions,user:{name:identity.username,displayName:identity.displayName}});
    if(method==='POST'&&path==='/api/jira/batch/change'){
      const key=String(body.key||'').trim().toUpperCase(),fail=(error,code)=>json({success:false,error,code},400);
      if(!/^[A-Z][A-Z0-9_]*-\d+$/.test(key))return fail('Enter a Change key like CHG-1001.','INVALID_KEY');
      if(/^CHG-\d+$/.test(key))return json({key,summary:'تغییر نمونه برای سامانه پرداخت',businessService:cmdb('Payments','ASSET-8103')});
      if(jiraIssues.has(key)||backlogStories.some(s=>s['Issue Key']===key))return fail(`${key} is a Story, not a Change.`,'NOT_A_CHANGE');
      const child=[...jiraIssues.values(),...backlogStories].find(s=>s.Change===key);
      if(!child)return fail(`${key} doesn’t exist in Jira, or you can’t see it. (Sandbox: try CHG-1001 or DEMO-100.)`,'CHANGE_NOT_FOUND');
      const service=batchOptions.known['Change Business Service'].find(o=>o.label===child['Business Service']);
      return json({key,summary:child['Change Summary']||key,businessService:service||null});
    }
    if(method==='GET'&&path==='/api/issue-batches/current')return json({batch:[...batches.values()].reverse().find(b=>!b.closed)||null});
    if(method==='GET'&&path==='/api/issue-batches')return json({batch:batches.get(url.searchParams.get('id'))||null});
    if(method==='POST'&&path==='/api/issue-batches/close'){const b=batches.get(body.id);if(b)b.closed=true;return json({message:'Batch closed.'});}
    if(method==='POST'&&path==='/api/jira/batch/resolve'){
      const b=batches.get(body.id),item=body.target==='change'?b?.change:b?.stories.find(s=>s.row===body.target);
      if(!item)return json({error:'That item isn’t waiting for a check.'},400);
      Object.assign(item,body.key?{key:String(body.key).toUpperCase(),state:'created',error:''}:{state:'pending',error:''});
      b.message='Updated. Retry to finish the batch.';return json({batch:b});
    }
    if(method!=='POST'||path!=='/api/jira/batch/run')return null;
    const plan=body.batch;
    if((plan?.stories||[]).length>100)return json({success:false,error:'A batch can have up to 100 Stories.',code:'BATCH_INVALID'},400);
    if(batches.get(plan?.id)?.closed)return json({success:false,error:'This batch was closed. Start a new batch.',code:'BATCH_CLOSED'},400);
    await new Promise(resolve=>setTimeout(resolve,900));
    const old=batches.get(plan.id);
    const b=old||{id:plan.id,createdAt:new Date().toISOString(),closed:false,change:{...plan.change,state:'pending',error:'',summary:''},stories:[]};
    if(!['created','existing'].includes(b.change.state))b.change={...plan.change,key:plan.change.mode==='existing'?plan.change.key:'',state:'pending',error:'',summary:''};
    const change=b.change;b.message='';
    if(change.state==='pending'){
      if(change.mode==='existing')Object.assign(change,{state:'existing',summary:'تغییر نمونه برای سامانه پرداخت',businessService:cmdb('Payments','ASSET-8103')});
      else if(/fail/i.test(change.fields.Summary))Object.assign(change,{state:'failed',error:'Customer: Object not found. (sandbox example)'});
      else Object.assign(change,{key:`CHG-${++issueCounter}`,state:'created',summary:change.fields.Summary});
    }
    if(change.state==='failed'){b.status='partial';b.message='The Change wasn’t created, so no Stories were created. '+change.error;batches.set(b.id,b);return json({batch:b});}
    const before=new Map(b.stories.map(s=>[s.row,s]));
    b.stories=plan.stories.map(s=>{
      const prior=before.get(s.row);
      const story=prior?.key?prior:{row:s.row,fields:s.fields,key:'',state:'pending',error:'',parent:{state:'pending',error:''},extra:{state:'none',error:''},links:[]};
      if(!story.key){
        if(/fail/i.test(s.fields.Summary))Object.assign(story,{fields:s.fields,state:'failed',error:'Business Service: Object not found. (sandbox example — change the summary and retry)'});
        else Object.assign(story,{fields:s.fields,key:`DEV-${++issueCounter}`,state:'created',error:'',parent:{state:'verified',error:''}});
      }
      const kept=new Map((prior?.links||[]).filter(l=>l.state==='verified').map(l=>[linkKey(s.row,l),l]));
      story.links=[...kept.values(),...s.links.filter(l=>!kept.has(linkKey(s.row,l))).map(l=>({...l,state:'pending',error:'',targetKey:''}))];
      return story;
    });
    const keyOf=row=>b.stories.find(s=>s.row===row)?.key;
    b.stories.forEach(s=>s.links.forEach(l=>{
      if(l.state==='verified')return;
      const target=l.target.startsWith('#')?keyOf(Number(l.target.slice(1))):l.target;
      if(!s.key||!target)Object.assign(l,{state:'waiting',error:`Waits for ${s.key?'Story '+l.target:'this Story'} to be created.`});
      else Object.assign(l,{state:'verified',error:'',targetKey:target});
    }));
    const done=b.stories.every(s=>s.state==='created'&&s.links.every(l=>l.state==='verified'));
    const made=b.stories.filter(s=>s.key).length;
    b.status=done?'done':'partial';
    b.message=done?`${change.state==='created'?'Created '+change.key+' and':'Under '+change.key+':'} ${made} Stor${made===1?'y':'ies'}, all linked and checked in Jira. (Sandbox — nothing was sent to Jira.)`
      :`${made} of ${b.stories.length} Stories created. Some items need attention; retry does only what’s missing. (Sandbox)`;
    batches.set(b.id,b);
    return json({batch:b});
  }
  const readBody=options=>{try{return JSON.parse(options.body||'{}')}catch{return {}}};
  const findStory=key=>stories.find(item=>item['Issue Key']===key);

  // ---- Planning writes, as the PI Planner server makes them ------------------------------------------------------
  // Ports of server.py, jira_fields.py, jira_writeback.py, pending_changes.py, jira_apply.py and story_revisions.py,
  // with the same checks, messages and replies. "Jira" is the fictional jiraIssues map below: nothing leaves the tab.
  // Who is signed in: the sandbox user, who owns the sandbox, or a sample teammate chosen in the sandbox chip to try the
  // planner with their access (demo-access.js gives each person the roles the sample Access rules set).
  const OWNER={username:'sandbox-user',displayName:'Sandbox User'};
  const identity={...OWNER};
  const signedIn=username=>{const want=normUser(username);return want?[[OWNER.username,OWNER.displayName],...Object.values(people)].find(([name])=>normUser(name)===want):undefined;};
  function setIdentity(username){const found=signedIn(username)||[OWNER.username,OWNER.displayName];Object.assign(identity,{username:found[0],displayName:found[1]});}
  class Refusal extends Error{constructor(message,status=400,code='',jira=false){super(message);Object.assign(this,{status,code,jira});}}
  // A JiraError on the server: its reply also carries success:false and a code.
  const jiraFail=(message,code='JIRA_API_ERROR',status=400)=>new Refusal(message,status,code,true);
  const refusalReply=error=>json({...(error.jira?{success:false}:{}),error:error.message,...(error.code?{code:error.code}:{})},error.status);
  const copy=value=>JSON.parse(JSON.stringify(value));
  const own=(row,key,fallback)=>Object.hasOwn(row,key)?row[key]:fallback;
  const chars=text=>[...text].length;
  // Key order does not matter, like Python's json.dumps(sort_keys=True).
  const stable=value=>JSON.stringify(value,(k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(x=>[x,v[x]])):v);
  const STORY_KEY=/^[A-Za-z][A-Za-z0-9_]*-\d+$/,STAGE=/^\d+-0[1-8]$/;
  const later=ms=>new Promise(resolve=>setTimeout(resolve,ms));

  const stageRules=()=>Object.fromEntries(['Analysis Stage','UX Stage','Test Stage'].map(label=>[label,'none']));
  const managedStages=()=>['Dev Stage'];
  function stagePlan(dev,rules=null,row={},activities=null){
    if(activities&&Object.keys(activities).length)throw new Refusal('Edit each stage separately.');
    if(dev!==''&&!/^\d+-0[1-8]$/.test(String(dev??'')))throw new Refusal('Dev Stage must use basket-01 through basket-08, or be blank.');
    return {'Dev Stage':dev};
  }
  function draftStagePlan(row){
    const plan=stagePlan(own(row,'Dev Stage','')),baseline=row['Jira Stage Values']||{};
    for(const label of ['Analysis Stage','UX Stage','Test Stage'])if(Object.hasOwn(baseline,label)&&own(row,label,'')!==baseline[label])plan[label]=own(row,label,'');
    return plan;
  }
  // Without a Jira field for UX Stage, UX is left alone (jira_writeback.writable).
  const writable=(plan,mapping)=>Object.fromEntries(Object.entries(plan).filter(([label])=>label!=='UX Stage'||mapping?.['UX Stage']));

  // server.validate: what every saved story must satisfy.
  const FIELDS=['Issue Key','Summary','Business Service','Dev Time','Dev Stage','Status','Team','Change','Predecessor','Successor'];
  const KEPT=['Assignee','Assignee ID','Jira Values','Jira Stage Values','Planning Locked','Stage Draft Version','Analysis Stage','Test Stage','Change Summary','Change BacklogRank','Parent Source','Basket','Basket Label','Priority','Relates','Relates Links','Source','Jira Dev Stage','Local Dev Stage','Issue Type','Reopen Count','UI UX Requirement','UI UX Time','Analysis Level','Root Cause Description','Test Time','Analysis Time','UX Stage','Change Customer','Change Target','Finish Together'];
  function number(value,label){
    const n=typeof value==='boolean'?Number(value):typeof value==='number'?value:typeof value==='string'&&value.trim()?Number(value.trim()):NaN;
    if(Number.isNaN(n))throw new Refusal(`${label} must be a number.`);
    if(!Number.isFinite(n)||n<0||n>1000000)throw new Refusal(`${label} must be between 0 and 1,000,000.`);
    return n;
  }
  function validate(row){
    const d=Object.fromEntries(FIELDS.map(f=>[f,String(row[f]??'').trim()]));
    if(!d['Issue Key'])throw new Refusal('Issue Key is required.');
    if(d.Team&&!sample.teams.includes(d.Team))throw new Refusal('Select a configured team.');
    if(!STORY_KEY.test(d['Issue Key']))throw new Refusal('Issue Key must be a Jira issue ID.');
    if(d['Dev Stage']&&!STAGE.test(d['Dev Stage']))throw new Refusal('Dev Stage must use basket-01 through basket-08, or be blank.');
    d['Dev Time']=d['Dev Time']?number(row['Dev Time'],'Dev Time'):null;
    for(const f of KEPT)if(Object.hasOwn(row,f))d[f]=row[f];
    const labels=own(row,'Labels',[]);
    d.Labels=Array.isArray(labels)?labels.map(x=>String(x).trim()).filter(Boolean):String(labels||'').split(/[;,\s]+/).filter(Boolean);
    d.Basket=Object.hasOwn(row,'Basket')?String(d.Basket||''):d['Dev Stage'].split('-')[0];
    if(d.Basket&&!/^\d+$/.test(d.Basket))throw new Refusal('Basket must be a number.');
    if(d.Basket&&d['Dev Stage']&&!d['Dev Stage'].startsWith(d.Basket+'-'))throw new Refusal('Dev Stage must belong to the story Basket.');
    return d;
  }
  const inScope=row=>sample.teams.includes(row?.Team);
  function requireStory(key){const item=findStory(key);if(!item||!inScope(item))throw new Refusal('Choose a story belonging to a configured team.');return item;}
  const sharesStages=(acting,owner)=>acting===owner||(sharedTeams.includes(acting)&&sharedTeams.includes(owner));

  // Revisions and field history, as the server's database triggers keep them (story_revisions.py, field_history.py).
  const HISTORY_FIELDS=['Summary','Business Service','Dev Time','Dev Stage','Status','Team','Change','Predecessor','Successor','Assignee','Priority','Labels','Analysis Stage','Test Stage','Basket','Basket Label','Relates','Change Summary','Change BacklogRank','Issue Type','Reopen Count','UI UX Requirement','UI UX Time','Analysis Level','Root Cause Description','Planning Locked','Candidate','Customer','ProductionGroup','Related Teams'];
  const revisions=new Map(),history=[];let historyId=0;
  const historyValue=(row,field)=>{if(field==='Assignee'){const v={displayName:row.Assignee||'',name:row['Assignee ID']||''};return v.displayName||v.name?v:null;}return row[field]??null;};
  function remember(key,field,oldValue,newValue,source,event='change',changedAt=new Date().toISOString(),actor=identity){
    history.push({id:++historyId,key,field,oldValue,newValue,actor:{username:actor.username,displayName:actor.displayName},changedAt,source,event});
  }
  function bump(key,actor=identity,at=new Date().toISOString()){revisions.set(key,{revision:(revisions.get(key)?.revision||0)+1,by:actor.displayName,at});}
  // The story record without its description, which the server keeps in a table of its own.
  const record=row=>JSON.stringify({...row,Description:undefined});
  // Save a story as the server's UPDATE does: a real change counts up the revision and logs each changed field.
  function commit(item,next,source,actor=identity,at){
    if(record(item)===record(next))return false;
    const key=item['Issue Key'];
    for(const field of HISTORY_FIELDS){
      const before=historyValue(item,field),after=historyValue(next,field);
      if(stable(before)!==stable(after))remember(key,field,before,after,source,'change',at,actor);
    }
    const description=item.Description;Object.keys(item).forEach(k=>delete item[k]);Object.assign(item,next,{Description:description});
    bump(key,actor,at);return true;
  }
  function checkRevision(key,base){
    if(base===undefined||base===null)return;
    if(typeof base!=='number'||!Number.isInteger(base))throw new Refusal('baseRevision must be a whole number.');
    const found=revisions.get(key)||{revision:0,by:'',at:''};
    if(found.revision===base)return;
    const when=found.at.length>=16?` at ${found.at.slice(11,16)} UTC`:'';
    throw new Refusal(`${found.by||'Someone'} changed ${key}${when}, after you opened it. Your edit was not saved. The page now shows their change; make your edit again if it still applies.`,409,'STORY_CHANGED');
  }
  const saved=key=>({message:'Saved',key,revision:revisions.get(key)?.revision||0});

  // Queued field edits (jira_fields.py): the local value changes at once and the Jira value it replaced is kept.
  const EDITABLE={Summary:'text',Assignee:'user',Priority:'choice',Labels:'labels','Dev Time':'number','Business Service':'choice','Root Cause Description':'multiline','Analysis Stage':'stage','Test Stage':'stage'};
  const multilineText=value=>value.replace(/\r\n?/g,'\n').trim();
  const fieldValue=(row,label)=>label==='Assignee'?{name:row['Assignee ID']||'',displayName:row.Assignee||''}:label==='Labels'?[...(row.Labels||[])]:row[label];
  const comparable=(label,value)=>stable(label==='Assignee'?(value&&typeof value==='object'&&!Array.isArray(value)?value.name??'':String(value||''))
    :label==='Labels'?(value||[]).map(String).sort():label==='Dev Time'?(value==null||value===''?null:Number(value)):EDITABLE[label]==='multiline'&&typeof value==='string'?multilineText(value):String(value||'').trim());
  const same=(label,a,b)=>comparable(label,a)===comparable(label,b);
  function assign(row,label,value){if(label==='Assignee'){row.Assignee=value?.displayName??'';row['Assignee ID']=value?.name??'';}else row[label]=value;}
  function normalizeField(row,label,value){
    const kind=Object.hasOwn(EDITABLE,label)?EDITABLE[label]:'';
    if(!kind)throw new Refusal(`${label} cannot be edited here.`);
    if(kind==='text'){
      value=String(value||'').trim();
      if(!value)throw new Refusal('Summary cannot be empty.');
      if(chars(value)>255)throw new Refusal('Summary must be 255 characters or fewer.');
      return value;
    }
    if(kind==='multiline'){
      if(typeof value!=='string')throw new Refusal(`${label} must be text.`);
      return multilineText(value);
    }
    if(kind==='number'){
      if(value==null||value==='')return null;
      const n=typeof value==='number'||typeof value==='boolean'?Number(value):typeof value==='string'&&value.trim()?Number(value.trim()):NaN;
      if(Number.isNaN(n))throw new Refusal('Dev Time must be a number of hours.');
      if(!(n>=0&&n<=1000000))throw new Refusal('Dev Time must be between 0 and 1,000,000 hours.');
      return n;
    }
    if(kind==='labels'){
      const items=(Array.isArray(value)?value:String(value||'').split(/[,\s]+/)).map(x=>String(x).trim()).filter(Boolean);
      if(items.some(x=>chars(x)>255))throw new Refusal('Each label must be 255 characters or fewer.');
      return [...new Set(items)].sort();
    }
    if(kind==='user'){
      if(!value||(typeof value==='object'&&!Array.isArray(value)&&!Object.keys(value).length))return {name:'',displayName:''};
      if(typeof value!=='object'||Array.isArray(value)||!String(value.name??'').trim())throw new Refusal('Choose an assignee from the list.');
      return {name:String(value.name).trim(),displayName:String(value.displayName||value.name).trim()};
    }
    value=String(value||'').trim();
    if(kind==='stage'){
      if(value&&!STAGE.test(value))throw new Refusal(`${label} must use basket-01 through basket-08, or be blank.`);
      const basket=String(row.Basket||'');
      if(value&&basket&&!value.startsWith(basket+'-'))throw new Refusal(`${label} must belong to basket ${basket}.`);
      return value;
    }
    if(chars(value)>255)throw new Refusal(`${label} must be 255 characters or fewer.`);
    return value;
  }
  function saveEdit(body,actor,at){
    const key=body.key,label=body.field,item=findStory(key);
    if(!item)throw new Refusal('Story not found. Dependency-only stories are read only.');
    const row=copy(item);
    if(!Object.hasOwn(EDITABLE,label))throw new Refusal(`${label} cannot be edited here.`);
    if(EDITABLE[label]==='stage'&&stageRules()[label]!=='none')
      throw new Refusal(`${label} is set from the Dev Stage by your Stage rules. Set ${label} to Don’t update in Settings to edit it directly.`);
    const queued={...(row['Jira Values']||{})};
    if(body.value==null){
      if(!Object.hasOwn(queued,label))return row;
      assign(row,label,queued[label]);delete queued[label];
    }else{
      const value=normalizeField(row,label,body.value),original=Object.hasOwn(queued,label)?queued[label]:fieldValue(row,label);
      assign(row,label,value);
      if(row.Source==='Jira'){if(same(label,value,original))delete queued[label];else queued[label]=original;}
    }
    row['Jira Values']=queued;
    const next=validate(row);commit(item,next,'planner_edit',actor,at);return next;
  }

  // Dev Stage edits (server.py /api/stage): a local draft until Apply to Jira; choosing Jira's value again cancels it.
  function saveStage(item,body,actor,at){
    const d=copy(item);
    if(!Object.hasOwn(body,'stage'))throw new Refusal("'stage'");
    const pending=!!d['Local Dev Stage'],jiraDev=pending?own(d,'Jira Dev Stage',own(d,'Dev Stage','')):own(d,'Dev Stage','');
    if(!pending)d['Jira Stage Values']={'Analysis Stage':own(d,'Analysis Stage',''),'UX Stage':own(d,'UX Stage',''),'Test Stage':own(d,'Test Stage','')};
    // A draft saved before UX was managed has no UX baseline; the story still holds Jira's value.
    else if(d['Jira Stage Values']&&!Object.hasOwn(d['Jira Stage Values'],'UX Stage'))d['Jira Stage Values']['UX Stage']=own(d,'UX Stage','');
    d['Jira Dev Stage']=jiraDev;d['Dev Stage']=body.stage;d['Stage Draft Version']=own(d,'Stage Draft Version',0)+1;
    if(d.Source==='Jira'&&body.stage===jiraDev){
      d['Local Dev Stage']=false;
      const values=d['Jira Stage Values'];delete d['Jira Stage Values'];Object.assign(d,values||{});
    }else{
      d['Local Dev Stage']=true;
      const rules=stageRules();let plan=null;
      try{plan=stagePlan(body.stage,rules,d,body.activities);}catch(error){if(!(error instanceof Refusal)||error.limit)throw error;}
      // A managed stage the plan leaves out keeps Jira's value, so the draft shows what Apply writes.
      if(plan)for(const label of managedStages(rules))d[label]=own(plan,label,own(d['Jira Stage Values']||{},label,''));
    }
    commit(item,validate(d),'planner_edit',actor,at);
  }

  // Cancel pending changes (pending_changes.py): back to the values Jira holds. Returns the kinds discarded.
  function discardStory(row,only){
    if(row.Source!=='Jira')return [];
    const kinds=[];
    if((only==null||only==='stage')&&row['Local Dev Stage']){
      row['Dev Stage']=own(row,'Jira Dev Stage',own(row,'Dev Stage',''));
      const values=row['Jira Stage Values'];delete row['Jira Stage Values'];Object.assign(row,values||{});
      row['Local Dev Stage']=false;
      row['Stage Draft Version']=own(row,'Stage Draft Version',0)+1;
      kinds.push('stage');
    }
    const queued={...(row['Jira Values']||{})};
    if((only==null||only==='fields')&&Object.keys(queued).length){
      Object.entries(queued).forEach(([label,value])=>assign(row,label,value));
      row['Jira Values']={};
      kinds.push('fields');
    }
    return kinds;
  }
  function discard(body){
    const keys=body.keys,only=body.only;
    if(!Array.isArray(keys)||!keys.length||keys.length>2000||!keys.every(k=>typeof k==='string'))throw new Refusal('Choose the stories whose pending changes to cancel.');
    if(only!=null&&only!=='stage'&&only!=='fields')throw new Refusal('Choose stage drafts, field edits, or both.');
    const done=[];let stageCount=0,fieldCount=0;
    for(const key of new Set(keys)){
      const item=findStory(key);if(!item)continue;
      const row=copy(item),kinds=discardStory(row,only);if(!kinds.length)continue;
      commit(item,validate(row),'cancel_pending');done.push(key);
      stageCount+=kinds.includes('stage');fieldCount+=kinds.includes('fields');
    }
    const count=done.length;
    return {count,keys:done,stages:stageCount,fields:fieldCount,message:`Cancelled pending changes for ${count} ${count===1?'story':'stories'}. Jira has not been changed.`};
  }

  // ---- The fictional Jira: what each sample issue holds there --------------------------------------------------------
  const JIRA_FIELDS=['Summary','Assignee','Assignee ID','Priority','Labels','Dev Time','Business Service','Dev Stage','Analysis Stage','UX Stage','Test Stage','Status','Change','Change Summary','Description','Root Cause Description'];
  const jiraIssues=new Map(stories.map(item=>[item['Issue Key'],copy({...Object.fromEntries(JIRA_FIELDS.map(f=>[f,item[f]])),Description:jiraDescription(item)})]));
  const jiraValue=(key,label)=>fieldValue(jiraIssues.get(key)||{},label);
  // A signed-in Jira session, as /api/jira/status returns it (jira_client.discover): the sandbox is always connected.
  const jiraFieldList=[['summary','Summary'],['assignee','Assignee'],['priority','Priority'],['labels','Labels'],['status','Status'],['parent','Parent'],
    ['customfield_10101','Related Teams'],['customfield_10102','Basket'],['customfield_10103','Business Service'],['customfield_10104','Dev Time'],
    ['customfield_10105','Dev Stage'],['customfield_10106','Analysis Stage'],['customfield_10107','Test Stage'],['customfield_10120','UX Stage'],['customfield_10108','UI/UX Requirement'],
    ['customfield_10109','UI/UX Time'],['customfield_10110','Analysis Level'],['customfield_10112','Root Cause Description'],['__parent_links__','Parent-Child link → parent Change']]
    .map(([id,name])=>({id,name}));
  const session={...identity,fields:jiraFieldList,
    mapping:{Parent:'__parent_links__','Related Teams':'customfield_10101',Basket:'customfield_10102','Business Service':'customfield_10103','Dev Time':'customfield_10104',
      'Dev Stage':'customfield_10105','UI UX Requirement':'customfield_10108','UI UX Time':'customfield_10109','Analysis Level':'customfield_10110','Root Cause Description':'customfield_10112','UX Stage':'customfield_10120'},
    writeMapping:{'Analysis Stage':'customfield_10106','UX Stage':'customfield_10120','Dev Stage':'customfield_10105','Test Stage':'customfield_10107'},
    linkTypes:[{id:'10000',name:'Blocks',inward:'is blocked by',outward:'blocks'},{id:'10003',name:'Relates',inward:'relates to',outward:'relates to'},
      {id:'10200',name:'Dependency',inward:'is predecessor of',outward:'depends on'},{id:'10600',name:'Parent-Child',inward:'child',outward:'parent'}]};
  let writeConfig={},jiraConfig=null,applyReview=null,previewState=null;
  const allAccess=()=>window.PIPlannerDemo?.currentAccess?.()||null;
  const jiraStatus=()=>({...copy(session),...identity,connected:true,access:allAccess(),writeConfig:copy(writeConfig),config:copy(jiraConfig||{})});
  const STAGE_ALIASES={'Analysis Stage':['analysis stage','analyses stage'],'UX Stage':['ux stage'],'Dev Stage':['dev stage'],'Test Stage':['test stage']};
  function validateMapping(mapping,labels){
    if(!mapping||typeof mapping!=='object'||Array.isArray(mapping))throw jiraFail('Map the stage fields before applying changes to Jira.');
    const missing=labels.filter(label=>!mapping[label]);
    if(missing.length)throw jiraFail('Map '+missing.join(', ')+' before applying changes to Jira.');
    const chosen=Object.fromEntries(labels.map(label=>[label,mapping[label]]));
    if(new Set(Object.values(chosen)).size!==labels.length)throw jiraFail('Each stage must use a different Jira field.');
    const known=new Map(session.fields.map(f=>[f.id,f.name.trim().toLowerCase()]));
    for(const [label,id] of Object.entries(chosen))
      if(!/^customfield_\d+$/.test(String(id))||!STAGE_ALIASES[label].includes(known.get(id)))
        throw jiraFail(`Select the Jira ${label} field. Analysis Stage also accepts the name Analyses Stage.`);
    return chosen;
  }
  const fieldIds=labels=>Object.fromEntries(labels.map(label=>[label,{Summary:'summary',Assignee:'assignee',Priority:'priority',Labels:'labels'}[label]||session.mapping[label]]));

  // Review, then apply one issue at a time (jira_apply.py): checked against the draft that was reviewed.
  const conflict=(message,code='JIRA_CONFLICT',status=409)=>jiraFail(message,code,status);
  function draftOf(row,rules){
    const queued=row['Jira Values']||{};
    return {stages:Object.fromEntries(['Local Dev Stage','Dev Stage','Jira Dev Stage','Jira Stage Values','Stage Draft Version','Analysis Stage','UX Stage','Test Stage'].map(k=>[k,row[k]??null])),
      baseline:queued,wanted:Object.fromEntries(Object.keys(queued).filter(k=>Object.hasOwn(EDITABLE,k)).map(k=>[k,fieldValue(row,k)])),rules,source:row.Source??null};
  }
  // A short digest of the draft; the server uses SHA-256, which needs a secure page here.
  const fingerprint=(row,rules)=>{let h=0x811c9dc5,g=0x01000193;for(const ch of stable(draftOf(row,rules))){const c=ch.codePointAt(0);h=Math.imul(h^c,16777619)>>>0;g=Math.imul(g^c,2246822519)>>>0;}
    return (h.toString(16).padStart(8,'0')+g.toString(16).padStart(8,'0')).repeat(4);};
  const token=()=>Array.from({length:32},()=>'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[Math.floor(Math.random()*64)]).join('');
  function prepare(key,mapping){
    const row=findStory(key);
    if(!row)throw conflict('Story no longer exists.');
    if(row.Source!=='Jira')throw conflict('Only imported Jira Stories can be applied.');
    const rules=stageRules(),baseline={...(row['Jira Values']||{})};
    if(Object.keys(baseline).some(label=>!Object.hasOwn(EDITABLE,label)))throw conflict('Unknown pending field; review the draft.');
    const wanted=Object.fromEntries(Object.keys(baseline).map(label=>[label,fieldValue(row,label)]));
    const ids=fieldIds(Object.keys(wanted));
    let stages={};
    try{stages=row['Local Dev Stage']?writable(draftStagePlan(row,rules),mapping):{};}
    catch(error){if(error instanceof Refusal&&error.limit)throw conflict(error.message+' Save the Dev Stage again.');throw error;}
    const stageIds=Object.keys(stages).length?validateMapping(mapping,Object.keys(stages)):{};
    if(Object.keys(stages).some(label=>Object.hasOwn(wanted,label)))throw conflict('Stage rules overlap a direct field edit. Reconcile the draft first.');
    Object.assign(wanted,stages);Object.assign(ids,stageIds);
    if(new Set(Object.values(ids)).size!==Object.keys(ids).length)throw conflict('Edited fields map to the same Jira field.');
    const stageBaseline=row['Jira Stage Values']||{};
    for(const label of Object.keys(stages)){
      if(label==='Dev Stage')baseline[label]=own(row,'Jira Dev Stage','');
      else if(Object.hasOwn(stageBaseline,label))baseline[label]=stageBaseline[label];
      else if(label==='UX Stage')baseline[label]=own(row,'UX Stage','');  // a draft saved before UX was managed
      else throw conflict('Stage baseline is missing. Refresh Jira and review the draft.');
    }
    return {row,rules,wanted,baseline,ids,stages};
  }
  function review(body){
    const keys=body.keys;
    if(!Array.isArray(keys)||!keys.length||keys.length>50)throw jiraFail('Review between 1 and 50 unique issues at a time.','APPLY_LIMIT',400);
    if(keys.some(k=>typeof k!=='string'||!STORY_KEY.test(k)))throw jiraFail('Invalid issue key.','APPLY_INVALID',400);
    if(new Set(keys).size!==keys.length)throw jiraFail('Duplicate issue keys.','APPLY_INVALID',400);
    const mapping={...session.writeMapping,...writeConfig},items=[];
    for(const key of keys){
      const p=prepare(key,mapping);
      if(Object.keys(p.wanted).length)items.push({key,fingerprint:fingerprint(p.row,p.rules),ids:p.ids,
        changes:Object.entries(p.wanted).map(([field,after])=>({field,before:p.baseline[field],after}))});
    }
    applyReview={token:token(),expires:Date.now()+600000,items:new Map(items.map(item=>[item.key,item])),mapping};
    return {token:applyReview.token,items:copy(items),uniqueIssues:items.length,writeOperations:items.length,estimatedCalls:items.length?2*items.length+Math.ceil(items.length/5)+1:0,maxCallsWithReadRetries:9*items.length+2*Math.ceil(items.length/5)};
  }
  async function applyIssue(body){
    const key=body.key,item=applyReview?.items.get(key);
    if(body.apply!==true||!item||body.token!==applyReview.token||Date.now()>applyReview.expires)throw conflict('Review this batch again before applying.','APPLY_REVIEW_REQUIRED');
    const mapping={...session.writeMapping,...writeConfig};
    if(stable(mapping)!==stable(applyReview.mapping))throw conflict('Stage mappings changed after review. Review again.');
    const p=prepare(key,mapping);
    if(fingerprint(p.row,p.rules)!==item.fingerprint||stable(p.ids)!==stable(item.ids))throw conflict('The draft, rules or mapping changed after review. Review again.');
    await later(450);  // Reading, writing and re-reading the issue takes Jira a moment.
    const before=Object.fromEntries(Object.keys(p.wanted).map(label=>[label,jiraValue(key,label)]));
    const changes=Object.keys(p.wanted).filter(label=>!same(label,before[label],p.wanted[label]));
    const conflicts=changes.filter(label=>!same(label,before[label],p.baseline[label]));
    if(conflicts.length)throw conflict('Jira changed since this draft: '+conflicts.join(', ')+'. Refresh and reconcile before applying.');
    const issue=jiraIssues.get(key);changes.forEach(label=>assign(issue,label,copy(p.wanted[label])));
    const newer=reconcile(key,p.wanted,p.stages,item.fingerprint);
    applyReview.items.delete(key);appliedKeys.add(key);
    const message=changes.length?'Saved and verified in Jira.':'Already matches Jira; no write sent.';
    return {message:message+(newer?' A newer local draft remains pending.':'')+' (Sandbox: nothing was sent to Jira.)',noOp:!changes.length,newerDraft:newer};
  }
  function reconcile(key,wanted,stages,reviewed){
    const item=findStory(key);
    if(!item)throw conflict('Jira verified; local Story was removed. Refresh Jira.','JIRA_UNCONFIRMED');
    const row=copy(item),matching=fingerprint(row,stageRules())===reviewed,queued={...(row['Jira Values']||{})};
    for(const [label,value] of Object.entries(wanted)){
      if(Object.hasOwn(stages,label)||!Object.hasOwn(queued,label))continue;
      if(same(label,fieldValue(row,label),value))delete queued[label];else queued[label]=value;
    }
    row['Jira Values']=queued;
    if(Object.keys(stages).length){
      row['Jira Dev Stage']=wanted['Dev Stage'];
      if(matching){Object.keys(stages).forEach(label=>{row[label]=wanted[label];});row['Local Dev Stage']=false;delete row['Jira Stage Values'];}
      // Stages this Apply left alone keep their earlier Jira values.
      else row['Jira Stage Values']={...(row['Jira Stage Values']||{}),...Object.fromEntries(Object.keys(stages).filter(label=>label!=='Dev Stage').map(label=>[label,wanted[label]]))};
    }
    // The server files this under its /api/jira/ source, so history shows it as a Jira refresh.
    commit(item,validate(row),'jira_refresh');
    return !matching;
  }
  // Mover (mover.py): the sample stories' Changes act as Jira's Parent-Child links. A move relinks them in the
  // fictional Jira and points the saved stories at their new parent, as the server does before the next refresh.
  const approvalDrafts=new Map();
  async function sandboxApprovalDraft(path,body) {
    const scope=identity.username+'|'+body.team+'|'+body.basket+'|';
    if(path.endsWith('/fields'))return json({fields:Object.fromEntries(['BasketCandidate','BasketReason','BasketStatus','BasketDescription','Scope Change'].map(k=>[k,{options:[],cmdb:false}]))});
    if(body.action==='list')return json({drafts:[...approvalDrafts].filter(([k])=>k.startsWith(scope)).map(([,v])=>v)});
    const old=body.id&&approvalDrafts.get(scope+body.id);
    if(body.id&&(!old||old.revision!==body.revision))throw jiraFail('Draft unavailable or changed. Reopen it.');
    let draft;
    if(body.action==='save') {
      if(old&&['applying','applied','partial'].includes(old.status))throw jiraFail('Create a new draft to change applied actions.');
      draft={...copy(body.draft),id:old?.id||crypto.randomUUID().replaceAll('-','').slice(0,24),revision:(old?.revision||0)+1,status:'draft',actions:[],updatedAt:new Date().toISOString()};
    } else if(body.action==='approve') {
      if(!old||!old.rows.length||old.rows.some(r=>r.status!=='ready'||!r.reason?.trim()))throw jiraFail('Read the stories and write their reasons first.');
      draft=copy(old);draft.actions=[];
      for(const g of draft.changes){
        if(g.target&&g.keys.length)draft.actions.push({kind:'move',source:g.source,target:g.target,keys:g.keys,state:'pending'});
        if(Object.keys(g.fields).length)draft.actions.push({kind:'fields',source:g.source,fields:g.fields,state:'pending'});
      }
      if(!draft.actions.length)throw jiraFail('Add at least one move or Change edit.');
      draft.status='approved';draft.approvedAt=new Date().toISOString();draft.approvalNote=body.approvalNote||'';draft.revision++;
    } else if(path.endsWith('/apply')) {
      if(!old||old.status!=='approved'||body.apply!==true)throw jiraFail('Record CTO approval first.');
      draft=copy(old);
      for(const a of draft.actions) {
        if(a.kind==='move'){
          const response=await sandboxMover('/api/jira/mover/move',{from:a.source,to:a.target,keys:a.keys});const result=await response.json();a.results=result.results;
          a.state=a.results.every(r=>r.state==='moved')?'done':'error';
        }else a.state='done';
      }
      draft.status=draft.actions.every(a=>a.state==='done')?'applied':'partial';draft.revision++;
    } else throw jiraFail('Unknown approval draft operation.');
    draft.updatedAt=new Date().toISOString();approvalDrafts.set(scope+draft.id,draft);saveState();return json({draft});
  }
  const cleanupPreviews=new Map(),cleanupJobs=new Map();let cleanupSerial=99000;
  const conflictExamples=[
    {key:'DEMO-600',type:'Change',summary:backlogStories[0]['Change Summary'],status:'Open',basket:'2603',epic:'',productionGroup:`${teamPrefix}Framework`},
    {key:'DEMO-700',type:'Change',summary:'بهبود سرویس پرداخت',status:'Open',basket:'2603',epic:'DEMO-800',productionGroup:`${teamPrefix}Framework`}
  ];
  const futureExamples=[
    {key:'DEMO-701',summary:'بهبود سرویس پرداخت - آتی'},
    {key:'DEMO-702',summary:'پرداخت مشتریان - آتی'}
  ];
  let conflictPreview=null;
  let conflictStories=[
    {key:'DEMO-711',summary:'بررسی موجودی حساب',team:`${teamPrefix}Framework`},
    {key:'DEMO-712',summary:'ثبت رسید پرداخت',team:`${teamPrefix}WebPortal; ${teamPrefix}A-Platform; ${teamPrefix}PlatformTest`}
  ];
  function sandboxEpicCleanup(path,body){
    const actor=identity.username,action=path.split('/').at(-1);
    if(action==='preview'){
      const epic=String(body.epic||'').trim().toUpperCase(),basket=String(body.basket||'');
      const converted=conflictExamples.find(row=>row.key===epic && row.type==='Epic');
      if(epic!=='DEMO-900'&&!converted)throw jiraFail('Sandbox Epic cleaner example: enter DEMO-900.');
      if(!/^\d+$/.test(basket))throw jiraFail('Enter a numbered basket.');
      const existing=[...cleanupJobs.values()].find(j=>j.epic===epic&&j.basket===basket);
      if(existing){if(existing.owner!==actor)throw jiraFail('This cleanup belongs to another account.');return json({job:copy(existing)});}
      const epicSummary=converted?.summary||'پاکسازی حماسه نمونه';
      const prefix=String(body.prefix||epicSummary),includeOther=false;
      const rows=(converted?backlogStories.filter(s=>s.Change===epic).map(s=>({key:s['Issue Key'],summary:s.Summary,basket:s.Basket,status:s.Status})):
        [{key:'CLEAN-101',summary:'Story in the selected basket',basket,status:'Open'},
        {key:'CLEAN-102',summary:'Story for a future basket',basket:'',status:'Open'},
        {key:'CLEAN-103',summary:'Cancelled story without a basket',basket:'',status:'Cancelled'},
        {key:'CLEAN-104',summary:'Story in a different basket',basket:basket==='2604'?'2603':'2604',status:'Open'}])
        .map(r=>({...r,type:'Story',devTime:'8',devStage:'',assignee:'Alex Morgan',state:'pending',message:''}));
      const group=r=>/cancelled|canceled/i.test(r.status)||r.basket===basket||(includeOther&&r.basket)?'basket':!r.basket?'future':'other';
      const d={id:'ec-'+Date.now(),owner:actor,epic,epicSummary,basket,prefix,includeOther,state:'preview',
        creationValues:{'Epic Link':epic,'Assignee':{name:actor},'Business Service':'Sandbox service'},
        groups:['basket','future'].map(id=>({id,summary:prefix+'-'+(id==='basket'?basket:'آتی'),key:'',state:'pending',error:'',rows:rows.filter(r=>group(r)===id)})),
        untouched:rows.filter(r=>group(r)==='other'),warnings:[],message:'',
        futureBasketFields:[{label:'BasketCandidate',value:''},{label:'BasketReason',value:'خروج تغییر محدوده'},{label:'BasketDescription',value:'خروج به علت Convert To Epic'},{label:'Scope Change',value:'کلی'}]};
      const token='cleanup-'+Date.now();cleanupPreviews.set(token,d);return json({preview:copy(d),token});
    }
    if(action==='run'){
      const d=body.jobId?cleanupJobs.get(body.jobId):cleanupPreviews.get(body.token);
      if(!d||d.owner!==actor)throw jiraFail('Preview again with this account.');
      if(d.state!=='complete'){
        if(!body.jobId&&body.assignments!==undefined&&body.assignments!==null){
          if(typeof body.assignments!=='object'||Array.isArray(body.assignments))
            throw jiraFail('Story assignments must be an object mapping issue keys to basket, future, or other.');
          const entries=[],byKey=new Map(),valid=new Set(['basket','future','other']);
          for(const g of d.groups)for(const r of g.rows){const k=String(r.key||'').trim().toUpperCase();entries.push([k,g.id,r]);byKey.set(k,r);}
          for(const r of d.untouched){const k=String(r.key||'').trim().toUpperCase();entries.push([k,'other',r]);byKey.set(k,r);}
          const normalized=new Map();
          for(const [rawKey,dest] of Object.entries(body.assignments)){
            const k=String(rawKey).trim().toUpperCase();
            if(typeof dest!=='string'||!valid.has(dest))
              throw jiraFail(`Invalid cleanup destination for ${k||'issue'}. Choose basket, future, or other.`);
            const row=byKey.get(k);
            if(!row)throw jiraFail(`${k||'Issue'} is not a direct child in this cleanup preview.`);
            if(row.error)throw jiraFail(`${k} is not readable in Jira and cannot be reassigned.`);
            if(String(row.type||'').toLowerCase()!=='story')
              throw jiraFail(`Only Stories can be moved between cleanup groups; ${k} is not a Story.`);
            if(normalized.has(k)&&normalized.get(k)!==dest)
              throw jiraFail(`Conflicting cleanup destinations were provided for ${k}.`);
            normalized.set(k,dest);
          }
          if(normalized.size){
            const buckets={basket:[],future:[],other:[]};
            for(const [k,def,r] of entries){
              const dest=normalized.get(k)||def;
              if(dest==='other'){const {state:_s,message:_m,...rest}=r;buckets.other.push(rest);}
              else buckets[dest].push({...r,state:'pending',message:''});
            }
            const moving=buckets.basket.length+buckets.future.length;
            if(moving<1)throw jiraFail('At least one direct child Story must remain in the Basket or Future Change.');
            if(moving>100)throw jiraFail('Epic cleaner supports up to 100 Stories per cleanup.');
            d.groups.find(g=>g.id==='basket').rows=buckets.basket;
            d.groups.find(g=>g.id==='future').rows=buckets.future;
            d.untouched=buckets.other;
          }
        }
        d.groups.forEach(g=>{g.key||='CHG-'+(++cleanupSerial);g.state='verified';if(g.id==='future')g.basketFieldsSet=true;g.rows.forEach(r=>{r.state='moved';r.message='Confirmed in the sandbox.';});});
        d.state='complete';
        d.message='Cleanup completed in the sandbox. No live Jira changes.';
        cleanupJobs.set(d.id,d);
      }
      return json({job:copy(d)});
    }
    throw jiraFail('No unknown sandbox creation to reconcile.');
  }
  function sandboxMover(path,body){
    if(path.startsWith('/api/jira/mover/epic-cleanup/'))return sandboxEpicCleanup(path,body);
    const changes=new Map([...imported.values(),...backlogStories].filter(row=>row.Change).map(row=>[row.Change,row['Change Summary']]));
    const cleanKey=(raw,label)=>{const key=String(raw||'').trim().toUpperCase();
      if(!STORY_KEY.test(key))throw jiraFail(`Enter the ${label} Change or Epic key, for example CHG-12345.`,'MOVER_BAD_KEY');return key;};
    const change=key=>{
      if(jiraIssues.has(key)||backlogStories.some(s=>s['Issue Key']===key))throw jiraFail(`${key} is a Story, not a Change or Epic.`,'MOVER_NOT_A_PARENT');
      if(!changes.has(key))throw jiraFail(`${key} doesn’t exist in Jira, or you can’t see it. (Sandbox: try DEMO-100 or DEMO-200.)`,'MOVER_NOT_FOUND');
      return {key,summary:changes.get(key),status:'Open',type:'Change'};
    };
    if(path==='/api/jira/mover/dashboard'){
      const wanted=stripTeamPrefix(body.team).toLowerCase();
      return json({rows:conflictExamples.filter(r=>stripTeamPrefix(r.productionGroup).toLowerCase()===wanted && body.plannerBasket===r.basket &&
        !r.resolved && !body.storyBasket && (!body.basket || body.basket===r.basket) &&
        (!body.epic || (body.epic==='has')===!!r.epic) && ![...cleanupJobs.values()].some(j=>j.epic===r.key&&j.state==='complete'))});
    }
    if(path==='/api/jira/mover/conflict/preview'){
      const source=conflictExamples.find(r=>r.key===body.source&&!r.resolved);
      if(!source)throw jiraFail('Refresh Change Conflicts.');
      const target=futureExamples.find(r=>r.key===(body.target||'DEMO-701'));
      if(!target)throw jiraFail('Choose a Change linked to DEMO-800. Try DEMO-702.');
      conflictPreview={owner:identity.username,source,action:source.epic?'move':'convert',target,stories:conflictStories,selectable:true,token:'review-'+Date.now()};
      return json(conflictPreview);
    }
    if(path==='/api/jira/mover/conflict/apply'){
      const plan=conflictPreview;
      if(!plan||plan.owner!==identity.username||plan.token!==body.token)throw jiraFail('Review this Change again.');
      conflictPreview=null;
      if(plan.action==='convert'){
        plan.source.type='Epic';
        return json({action:'clean',source:plan.source});
      }
      const selected=plan.stories.filter(s=>Array.isArray(body.keys)&&body.keys.includes(s.key));
      if(!selected.length||selected.length!==body.keys.length)throw jiraFail('Choose Stories from this review.');
      conflictStories=plan.stories.filter(s=>!body.keys.includes(s.key));
      plan.source.resolved=!conflictStories.length;
      return json({message:`Moved ${selected.length} ${selected.length===1?'Story':'Stories'} to ${plan.target.key} in the sandbox.`,target:plan.target,
        results:selected.map(s=>({key:s.key,state:'moved',message:''}))});
    }
    if(path==='/api/jira/mover/children'){
      const parent=change(cleanKey(body.key,'source'));
      return json({change:parent,warnings:[],children:[...jiraIssues.entries()].filter(([,issue])=>issue.Change===parent.key).map(([key,issue])=>{
        const row=fromJira(key);
        return {key,summary:issue.Summary,type:'Story',status:issue.Status,assignee:issue.Assignee||'',basket:row.Basket||'',devStage:issue['Dev Stage']||'',
          team:`${teamPrefix}${row.Team}`,devTime:issue['Dev Time']==null?'':String(issue['Dev Time']),basketLabel:basketLabels[row.Basket]||row.Basket||''};
      })});
    }
    if(path!=='/api/jira/mover/move')throw jiraFail('Unknown mover operation.');
    const source=cleanKey(body.from,'current'),target=cleanKey(body.to,'target');
    if(source===target)throw jiraFail('Choose a different target; the Stories are already under it.','MOVER_SAME_CHANGE');
    const keys=cleanKeys(body.keys);
    change(source);const parent=change(target);
    const results=keys.map(key=>{
      const issue=jiraIssues.get(key);
      if(!issue)return {key,state:'failed',message:'Not found in Jira, or you can’t see it.'};
      if(issue.Change!==source)return {key,state:'failed',message:`Not a child of ${source} in Jira any more. Reload the list.`};
      Object.assign(issue,{Change:parent.key,'Change Summary':parent.summary});
      const item=findStory(key);
      if(item)commit(item,{...copy(item),Change:parent.key,'Change Summary':parent.summary,'Parent Source':'Parent-Child issue link'},'jira_refresh');
      return {key,state:'moved',message:''};
    });
    const count=results.filter(r=>r.state==='moved').length;
    return json({results,target:parent,message:`Moved ${count} of ${keys.length} stor${keys.length===1?'y':'ies'} from ${source} to ${target}. (Sandbox: nothing was sent to Jira.)`});
  }
  // Story page (/story/KEY?sandbox=1): a sample story as Jira's issue view would return it, with fictional comments.
  // A Change key (DEMO-100) opens too, listing its stories as children.
  const person=id=>{const p=Object.values(people).find(([key,name])=>key===id||name===id);return p?{name:p[1],key:p[0],avatar:''}:null;};
  const daysAgo=(days,hour=10)=>{const d=new Date();d.setDate(d.getDate()-days);d.setHours(hour,days*7%60,0,0);return d.toISOString();};
  const statusCategory=status=>/^(closed|done|resolved|ready to test)$/i.test(status)?'done':/^(in progress|reopen)$/i.test(status)?'indeterminate':'new';
  const keysOf=text=>String(text||'').split(/\s+/).filter(Boolean);
  const brief=(item,relation)=>({key:item['Issue Key'],summary:item.Summary,status:item.Status,type:'Story',...(relation?{relation}:{})});
  const sampleComments=item=>{
    const owner=item['Assignee ID'],lead=owner==='nina.brooks'?'liam.chen':'nina.brooks',stage=item['Dev Stage']||'the next stage';
    const lines=[[lead,9,`Planned for *${stage}*. ${item['Dev Time']?`Estimate is ${item['Dev Time']}h.`:'It still needs an estimate.'}`],
      [owner,6,item.Predecessor?`Waiting on ${keysOf(item.Predecessor).join(' and ')} before the integration part.`:'Started on the API part; no blockers so far.'],
      [owner,6,'برآورد را بعد از جلسه تحلیل به‌روز می‌کنم.'],
      ['sandbox-user',2,item.Status==='Closed'?'Closed after the demo with the product owner.':'Can we keep this in the current basket? The CTO list is due this week.'],
      [lead,1,item.Status==='Reopen'?'Reopened: the fix did not cover the empty-list case.':'Yes, it stays. I will confirm in the stage review.']];
    return lines.map(([who,days,body],i)=>{const author=who==='sandbox-user'?{name:'Sandbox User',key:'sandbox-user',avatar:''}:person(who);
      return {id:String(10000+i),author,created:daysAgo(days,9+i),updated:daysAgo(days,9+i),body};});
  };
  // Both read Jira, so they show Jira's values; the story page lays the planner's drafts over them itself.
  const jiraRow=key=>imported.has(key)?fromJira(key):backlogStories.find(s=>s['Issue Key']===key);
  function sandboxIssue(key){
    const item=jiraRow(key);
    if(item){
      const prev=keysOf(item.Predecessor).map(findStory).filter(Boolean),next=keysOf(item.Successor).map(findStory).filter(Boolean);
      const parent=item.Change?{key:item.Change,summary:item['Change Summary']||'',status:'Open',type:'Change'}:null;
      const comments=sampleComments(item),stage=item['Dev Stage'];
      return {key,summary:item.Summary,type:'Story',status:item.Status,statusCategory:statusCategory(item.Status),priority:item.Priority||'',
        created:daysAgo(30),updated:daysAgo(1,16),assignee:person(item['Assignee ID']),reporter:person('nina.brooks'),me:{displayName:identity.displayName},
        jiraUrl:'',planning:{candidate:item.Basket?'Yes':'No',basket:item.Basket||'',basketLabel:basketLabels[item.Basket]||item.Basket||'',
          devStage:stage||'',analysisStage:item['Analysis Stage']||'',testStage:item['Test Stage']||'',devTime:item['Dev Time']==null?'':String(item['Dev Time']),
          businessService:item['Business Service']||'',productionGroup:`${teamPrefix}${item.Team}`,relatedTeams:[`${teamPrefix}${item.Team}`],labels:[...(item.Labels||[])]},
        description:item.Description||'',
        acceptanceCriteria:'* برای همه مشتریان نمونه کار می‌کند\n* پیام‌های خطا فارسی نمایش داده می‌شوند\n* با آزمون خودکار پوشش داده شده است',
        parents:parent?[parent]:[],children:[],links:[...prev.map(s=>brief(s,'depends on')),...next.map(s=>brief(s,'is predecessor of')),...relatedStories(key),...bugLinks(key)],
        comments,commentTotal:comments.length,keywords:summaryKeywords(item.Summary),
        relatedKeys:[...(parent?[parent.key]:[]),...prev,...next,...bugLinks(key)].map(x=>x.key||x['Issue Key']||x).slice(0,15),
        fieldsFound:['Acceptance Criteria','Candidate','ProductionGroup'],warnings:[]};
    }
    const bug=sampleBugSnapshot().bugs[key];
    if(bug&&!bug.unavailable){
      const links=bugLinks(key);
      return {key,summary:bug.summary,type:'Bug',status:bug.status,statusCategory:bug.statusCategory,priority:bug.priority,created:daysAgo(12),updated:daysAgo(1,11),
        assignee:person(bug.assignee),reporter:person('Nina Brooks'),me:{displayName:identity.displayName},jiraUrl:'',
        planning:{candidate:null,basket:'',basketLabel:'',devStage:'',analysisStage:'',testStage:'',devTime:'',businessService:'',productionGroup:bug.team,relatedTeams:[bug.team],labels:[]},
        description:'Fictional sample bug.',acceptanceCriteria:'',parents:[],children:[],links,comments:[],commentTotal:0,keywords:summaryKeywords(bug.summary),
        relatedKeys:links.map(l=>l.key).slice(0,15),fieldsFound:['ProductionGroup'],warnings:[]};
    }
    const children=[...[...imported.keys()].map(fromJira),...backlogStories].filter(s=>s.Change===key);
    if(!children.length)return null;
    return {key,summary:children[0]['Change Summary']||key,type:'Change',status:'Open',statusCategory:'new',priority:'Medium',
      created:daysAgo(40),updated:daysAgo(3),assignee:person('nina.brooks'),reporter:person('nina.brooks'),me:{displayName:identity.displayName},jiraUrl:'',
      planning:{candidate:null,basket:children[0].Basket||'',basketLabel:basketLabels[children[0].Basket]||children[0].Basket||'',devStage:'',analysisStage:'',testStage:'',devTime:'',
        businessService:children[0]['Business Service']||'',productionGroup:'',relatedTeams:[...new Set(children.map(s=>s.Team))],labels:[]},
      description:'Fictional sample Change. Its stories are listed below.',acceptanceCriteria:'',parents:[],children:children.map(s=>brief(s)),links:[],
      comments:[],commentTotal:0,keywords:[],relatedKeys:children.map(s=>s['Issue Key']).slice(0,15),fieldsFound:['ProductionGroup'],warnings:[]};
  }
  function sandboxDependencies(key){
    const item=jiraRow(key);
    if(!item){const view=sandboxIssue(key);return view&&{root:{'Issue Key':key,'Issue Type':view.type,Summary:view.summary,Status:view.status,Source:'Jira','Dependency Warning':'',
      Predecessor:'',Successor:'','Business Service':'','Dev Time':'','Dev Stage':'','Analysis Stage':'','Test Stage':''},records:[],warnings:[],capped:false,limit:150};}
    // The whole chain both ways, like Jira's dependency walk.
    const seen=new Set([key]),queue=[item],records=[];
    const record=row=>{const {Description,...rest}=row;return rest;};
    while(queue.length){const s=queue.shift();for(const k of [...keysOf(s.Predecessor),...keysOf(s.Successor)]){const next=jiraRow(k);if(next&&!seen.has(k)){seen.add(k);records.push(record(next));queue.push(next);}}}
    return {root:record(item),records,warnings:[],capped:false,limit:150};
  }
  // A bug's links as Jira words them from this issue's side: the story "is blocked by" the bug, the bug "blocks" it.
  const BUG_WORDING={'is blocked by':'blocks','relates to':'relates to'};
  // A few non-ordering links between sample stories, so the Story View shows links other than predecessor/successor.
  const STORY_LINKS=[['DEMO-103','DEMO-302','relates to','relates to'],['DEMO-104','DEMO-202','blocks','is blocked by'],['DEMO-401','DEMO-301','clones','is cloned by']];
  function relatedStories(key){
    return STORY_LINKS.flatMap(([a,b,outward,inward])=>{const other=key===a?findStory(b):key===b?findStory(a):null;return other?[brief(other,key===a?outward:inward)]:[];});
  }
  function bugLinks(key){
    const snap=sampleBugSnapshot(),issue=k=>{const b=snap.bugs[k];if(b)return b.unavailable?null:{key:k,summary:b.summary,status:b.status,type:'Bug'};
      const row=jiraRow(k);return row?{key:k,summary:row.Summary,status:row.Status,type:'Story'}:null;};
    return [...snap.edges,...snap.underOthers.map(u=>({from:u.story,to:u.bug,relation:u.relation}))].flatMap(e=>{
      const other=e.from===key?issue(e.to):e.to===key?issue(e.from):null;
      return other?[{...other,relation:e.from===key?e.relation:BUG_WORDING[e.relation]}]:[];
    });
  }
  // outlook_search.summary_keywords: meaningful words of a summary, at most 8, no stopwords or issue keys.
  const STOPWORDS=new Set(`و در به از که این آن با را برای تا یا هم های ها هاي شده شود شوند میشود می نمی است هست نیست بود باشد باشند
    کرد کردن کند کنند کنیم شد صورت روی بر اما اگر بین پس همه هر چه نیز دیگر خود ما شما آنها ایشان یک دو سه
    مورد موارد جهت طریق توسط ارائه انجام ایجاد امکان بررسی اضافه افزودن تغییر تغییرات اصلاح جدید مربوط مربوطه
    سرویس سرویسهای دریافت ارسال نمایش ثبت درخواست پیاده سازی قابلیت عدم بدون طبق اساس داخل بخش حالت نحوه
    the a an and or of to in on for with from by at as is are be was were this that these those it its into via per
    not no new add adding added update updating change changes fix support feature implement implementation create
    remove get set use using service services request requests api`.split(/\s+/).filter(Boolean));
  function summaryKeywords(summary){
    const found=[];
    const text=String(summary||'').replace(/[يى]/g,'ی').replace(/ك/g,'ک').replace(/ة/g,'ه').replace(/ـ/g,'').replace(/[\u064B-\u065F\u0670]/g,'')
      .replace(/[۰-۹]/g,d=>String(d.charCodeAt(0)-0x06F0)).replace(/[٠-٩]/g,d=>String(d.charCodeAt(0)-0x0660));
    for(let token of text.split(/[^\p{L}\p{N}_.\-]+/u)){
      token=token.replace(/^[._-]+|[._-]+$/g,'');
      const folded=token.toLowerCase();
      if([...token].length<3||STOPWORDS.has(folded)||/^[A-Z][A-Z0-9_]*-\d+$/.test(token.toUpperCase())||(/^\d+$/.test(token)&&token.length<4)
        ||!/^[\p{L}\p{N}_.\-]{2,40}$/u.test(token)||found.some(x=>x.toLowerCase()===folded))continue;
      found.push(token);if(found.length===8)break;
    }
    return found;
  }
  const sampleEmails={'DEMO-102':[{subject:'DEMO-102 | زمان تحویل سرویس نمای کلی حساب',sender:'jordan.lee@example.com',senderName:'Jordan Lee',receivedDate:daysAgo(3).slice(0,10),
    body:'Hi Alex,\n\nCan DEMO-102 be ready before DEMO-104 starts in stage 3? The dashboard team is waiting for it.\n\nThanks,\nJordan\n\n(Fictional sample email)',jiraKeys:['DEMO-102','DEMO-104']}]};
  const liveFetch=window.fetch.bind(window),modules=[];
  // Performance tab: this tab's API answers are timed for real; Jira calls, refreshes and database work are
  // simulated (the sandbox has neither), from a fixed seed so every reload shows the same sample history.
  let perfStore=null,perfSeed=7;
  const perfRandom=(lo,hi)=>lo+((perfSeed=perfSeed*16807%2147483647)/2147483647)*(hi-lo);
  function simulateRefresh(store,count,{slowCall=false}={}){
    let fetch=0;const call=(op,lo,hi,extra={})=>{const ms=perfRandom(lo,hi);store.record('jira.call',ms,{op,ok:true,status:200,retry:0,...extra});return ms;};
    call('myself',120,260);
    for(let page=0;page<Math.max(1,Math.ceil(count/37));page++)fetch+=call('search',380,1300);
    if(slowCall){store.record('jira.call',4200,{op:'search',ok:false,status:503,retry:0,code:'JIRA_UNAVAILABLE'});fetch+=4200+call('search',500,900,{retry:1});}
    let dependencies=0;for(let i=0;i<3;i++)dependencies+=call('search',300,900);
    const changes=call('issue read',150,420)+call('issue read',150,420);
    const resources=call('search',260,700);
    const write=perfRandom(35,140);
    for(let i=0;i<3;i++)store.record('sqlite.unit',perfRandom(2,18),{ok:true});
    store.record('sqlite.unit',write,{ok:true});
    const stages=[['story_fetch',fetch],['dependency_fetch',dependencies],['change_ranks',changes],['resources',resources],['sqlite_update',write]];
    stages.forEach(([name,ms])=>store.record('jira.refresh.'+name,ms));
    const total=stages.reduce((a,[,ms])=>a+ms,0)+perfRandom(80,200);
    store.record('jira.refresh.total_refresh',total,{stories:count});
    return total;
  }
  function perf(){
    if(perfStore||!window.PIPlannerPerf?.createStore)return perfStore;
    perfStore=window.PIPlannerPerf.createStore();
    // Sample history: two earlier refreshes (one with a Jira hiccup that was retried) and some saves.
    simulateRefresh(perfStore,stories.length,{slowCall:true});
    for(let i=0;i<8;i++)perfStore.record('sqlite.unit',perfRandom(1,9),{ok:true});
    simulateRefresh(perfStore,stories.length);
    return perfStore;
  }
  const perfGauges=()=>({memory:{hint:'Sandbox: no server process'},sessions:0,refreshRunning:false,
    database:{stories:stories.length,dependency_stories:sample.dependencies?.length||0,archived_stories:0}});
  // AI Agents (Beta) in the sandbox: the fictional DEMO-102 run (ai-agents-demo.json), played back as if live.
  // "Start" on another sample issue plays the same fictional run for that key, after a short "Hermes is starting" pause.
  let agentsDemo=null;
  const AGENT_STARTS='pi-planner-sandbox-ai-agents-starts',START_DELAY=4000;
  const agentStarts=()=>{try{return JSON.parse(sessionStorage.getItem(AGENT_STARTS)||'{}');}catch{return {};}};
  function agentRun(demo,key,started){
    const swap=value=>key==='DEMO-102'?value:JSON.parse(JSON.stringify(value).split('DEMO-102').join(key));
    const run=swap(demo.run),all=run.events,count=Math.min(all.length,3+Math.floor((Date.now()-started)/1500)),done=count>=all.length;
    // Stamp the released events as if they happened now: the newest at the moment it was released, the earlier ones keeping
    // their real gaps, so the round table's lamps (on for 2 minutes after an agent writes) light only the recent agents.
    const shift=started+Math.max(0,count-3)*1500-Date.parse(all[count-1].t),events=all.slice(0,count).map(e=>({...e,t:new Date(Date.parse(e.t)+shift).toISOString()}));
    const queries=events.filter(e=>e.type==='query'),summary={...run.run,state:done?'done':'running',
      round:queries.reduce((m,e)=>Math.max(m,e.round||1),1),lookups:queries.length,findings:events.filter(e=>e.kind==='finding').length,
      messages:events.filter(e=>e.type==='note'&&e.to).length,headline:done?(run.report.headline?.text||run.report.facts?.[0]?.title||run.report.facts?.[0]?.text||null):null,started:events[0].t,updated:events[events.length-1].t};
    return {case:run.case,summary,detail:{...run,run:summary,events,report:done?run.report:null},evidence:swap(demo.evidence)};
  }
  async function sandboxAIAgents(url,options){
    agentsDemo=agentsDemo||liveFetch('/ai-agents-demo.json').then(r=>r.json());
    const demo=await agentsDemo,now=Date.now(),starts=agentStarts();
    if(!starts['DEMO-102']){starts['DEMO-102']=now;sessionStorage.setItem(AGENT_STARTS,JSON.stringify(starts));}
    if(url.pathname==='/api/ai-agents/start'){
      if((options.method||'GET').toUpperCase()==='POST'){
        const key=String(readBody(options)?.key||'');
        if(!/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(key))return json({error:'Unknown issue key.'},400);
        if(!starts[key]){starts[key]=now+START_DELAY;sessionStorage.setItem(AGENT_STARTS,JSON.stringify(starts));}
        if(starts[key]>now)return json({state:'starting',run_id:'sandbox-run'});
        const run=agentRun(demo,key,starts[key]);
        return json({state:run.summary.state,case:run.case});
      }
      const key=url.searchParams.get('key')||'';
      if(!starts[key]||starts[key]>now)return json({state:starts[key]?'starting':'none'});
      const run=agentRun(demo,key,starts[key]);
      return json({state:run.summary.state,case:run.case});
    }
    const runs=Object.entries(starts).filter(([,at])=>at<=now).sort((a,b)=>b[1]-a[1]).map(([key,at])=>agentRun(demo,key,at));
    if(url.pathname==='/api/ai-agents/runs')return json({configured:true,runs:runs.map(r=>r.summary)});
    const run=runs.find(r=>r.case===url.searchParams.get('case'));
    if(!run)return json({error:'This run is not in the cases folder.'},404);
    if(url.pathname==='/api/ai-agents/run')return json(run.detail);
    const record=run.evidence[url.searchParams.get('id')];
    return record?json(record):json({error:'This evidence is not in the run.'},404);
  }
  window.fetch=async(input,options={})=>{
    const url=new URL(typeof input==='string'||input instanceof URL?input:input.url,location.href);
    if(!url.pathname.startsWith('/api/'))return liveFetch(input,options);
    if(url.pathname.startsWith('/api/ai-agents/'))return sandboxAIAgents(url,options);
    const method=(options.method||input.method||'GET').toUpperCase(),store=perf();
    syncState();  // another sandbox tab may have saved since this one last asked
    try{authorize(method,url.pathname);}catch(error){if(error instanceof Refusal)return refusalReply(error);throw error;}
    if(url.pathname.startsWith('/api/perf')){
      if(!store)return json({error:'The Performance tab is still loading.'},503);
      if(url.pathname==='/api/perf')return json({...store.snapshot(perfGauges()),sandbox:true});
      if(method==='POST'&&url.pathname==='/api/perf/samples'){try{return json(store.ingest(readBody(options)));}catch(error){return json({error:error.message},400);}}
      if(method==='POST'&&url.pathname==='/api/perf/reset'){store.reset();return json({message:'Performance counters cleared in this tab.'});}
    }
    const started=store?performance.now():0,response=await answer(input,options);
    if(method!=='GET'&&!(method==='POST'&&url.pathname==='/api/jira/story-bugs'))saveState();
    if(store){
      let took=performance.now()-started;
      const bytes=(await response.clone().text()).length;
      if(url.pathname==='/api/data')store.record('workspace.load',took,{stories:stories.length,dependencies:sample.dependencies?.length||0,bytes});
      if(method==='POST'&&url.pathname==='/api/jira/refresh'&&response.ok)took=simulateRefresh(store,stories.length);
      store.record('http',took,{method,path:url.pathname,status:response.status,bytes});
    }
    return response;
  };

  // ---- Workspace, settings and other local screens -----------------------------------------------------------------
  const appliedKeys=new Set();
  // What each route needs (access_control.py ROUTES): [action, screen]. Routes not listed are unknown there too.
  const ROUTES=new Map();
  const routes=(method,action,screen,...paths)=>paths.forEach(path=>ROUTES.set(method+' '+path,[action,screen&&'screen:'+screen]));
  routes('GET','view',null,'/api/data','/api/teams','/api/bugs','/api/field-history');
  routes('GET','view',null,'/api/ai/status');
  routes('POST','view',null,'/api/ai/chat');
  routes('GET','export',null,'/api/export.xlsx');
  routes('POST','export',null,'/api/export.xlsx');
  routes('GET','view','basket_plan_change','/api/basket-plan-change','/api/basket-plan-change/email');
  routes('GET','view','batch_creator','/api/issue-batches','/api/issue-batches/current','/api/jira/batch/template.xlsx');
  routes('GET','view','performance','/api/perf');
  routes('GET','manage_access',null,'/api/ops/status');
  routes('POST','manage_access',null,'/api/ops/jira-traffic');
  routes('GET','manage_access',null,'/api/basket-balance');
  routes('POST','manage_access',null,'/api/jira/basket-balance');
  routes('POST','manage_access',null,'/api/stage-plan-settings','/api/stage-plan-ranges');
  routes('POST','manage_access',null,'/api/jira/refresh-all-teams');
  routes('GET',null,null,'/api/access');
  routes('POST','edit',null,'/api/stage','/api/field-edit','/api/description','/api/story','/api/stages/clear','/api/pending/discard');
  routes('POST','edit','basket_plan_change','/api/basket-plan-change');
  routes('POST','edit','batch_creator','/api/issue-batches/close','/api/issue-batches/parse');
  routes('POST','settings',null,'/api/resource-config','/api/view-settings','/api/jira/write-config');
  routes('POST','settings','performance','/api/perf/reset');
  routes('POST','refresh',null,'/api/jira/refresh','/api/jira/preview','/api/jira/resources','/api/jira/bugs','/api/jira/import');
  routes('POST','import',null,'/api/import');
  routes('POST','publish',null,'/api/jira/apply-stage','/api/jira/apply-fields','/api/jira/apply-review','/api/jira/apply-issue');
  routes('POST','publish','batch_creator','/api/jira/batch/run','/api/jira/batch/resolve');
  routes('POST','publish','mover','/api/jira/mover/move','/api/jira/mover/conflict/apply','/api/jira/mover/epic-cleanup/run','/api/jira/mover/epic-cleanup/resolve');
   routes('POST','view',null,'/api/jira/baskets','/api/jira/users','/api/jira/stage-status','/api/jira/story-bugs','/api/perf/samples');
  routes('POST','view',null,'/api/jira/calculator/load');
  routes('POST','publish',null,'/api/jira/calculator/review','/api/jira/calculator/apply');
  routes('POST','view','batch_creator','/api/jira/batch/options','/api/jira/batch/change');
  routes('POST','view','mover','/api/jira/mover/children','/api/jira/mover/dashboard','/api/jira/mover/conflict/preview','/api/jira/mover/epic-cleanup/preview');
  routes('POST','view','cto_approval','/api/jira/cto-approval/issues','/api/jira/cto-approval/drafts','/api/jira/cto-approval/fields');
  routes('POST','publish','cto_approval','/api/jira/cto-approval/apply');
  routes('POST','view',null,'/api/jira/report');
  routes('POST','view',null,'/api/jira/sprint','/api/jira/sprint-plan');
  routes('POST','view',null,'/api/jira/pi-plan','/api/jira/pi-plan/change','/api/jira/pi-plan/status');
  routes('POST','publish',null,'/api/jira/pi-plan/apply');
  routes('POST','view',null,'/api/jira/sprint-bugs');
  routes('POST','view',null,'/api/jira/basket-planner','/api/jira/basket-history');
  routes('GET','view',null,'/api/sprint-meetings');
  routes('POST','view',null,'/api/sprint-meetings');
  routes('GET','view',null,'/api/meeting-notes');
  routes('POST','view',null,'/api/meeting-notes');
  routes('POST','mail',null,...['status','search','message','attachment','open','pending','claim','related'].map(name=>'/api/outlook/'+name));
  routes('GET','manage_access',null,'/api/access/admin','/api/access/admin/export','/api/access/admin/history');
  routes('POST','manage_access',null,...['role','role/delete','person','person/remove','settings','import/preview','import','sign-out'].map(name=>'/api/access/admin/'+name));
  const PUBLIC=new Set(['GET /api/version','GET /api/health','POST /api/jira/connect','POST /api/outlook/import','POST /api/jira/status','POST /api/jira/disconnect']);
  const routeRequirement=(method,path)=>ROUTES.get(method+' '+path)||(method==='GET'&&/^\/api\/issues\/[A-Za-z][A-Za-z0-9_]*-\d+\/(preview|view|dependencies)$/.test(path)?['view',null]:null);
  // access_control.authorize: every request is checked against the signed-in person's access before it is answered.
  function authorize(method,path){
    if(path==='/api/excel/workbook'&&(method==='GET'||method==='POST')){
      const action=method==='GET'?'view':'edit',access=allAccess();
      if(access&&!access.permissions.includes(action))throw jiraFail(`Your access doesn't include ${access.labels[action]}.`,'ACCESS_DENIED',403);
      return;
    }
    // Standalone polls have their own organizer checks, independently of planner/Jira roles.
    if((method==='GET'||method==='POST')&&/^\/api\/polls(?:\/[A-Za-z0-9_-]{24}(?:\/(vote|settings))?)?$/.test(path))return;
    // Combiner checks its own screen, action and authorship (demo-combiner.js), like combiner.py.
    if(/^\/api\/combiner(?:\/|$)/.test(path))return;
    // Trending checks screen access and line ownership in its browser-only adapter.
    if(/^\/api\/trending(?:\/|$)/.test(path))return;
    // Community's browser-only preview adapter refuses unsupported operations.
    if(/^\/api\/community\//.test(path))return;
    if(PUBLIC.has(method+' '+path))return;
    const needs=routeRequirement(method,path);
    if(!needs)throw jiraFail('Unknown or unsupported API operation.','API_NOT_FOUND',404);
    const access=allAccess();if(!access)return;  // demo-access.js is not loaded (some tests): everything is allowed
    const [action,screen]=needs;
    if(action&&!access.permissions.includes(action))throw jiraFail(`Your access doesn't include ${access.labels[action]}.`,'ACCESS_DENIED',403);
    if(screen&&!access.permissions.includes(screen))throw jiraFail(`Your access doesn't include the ${access.labels[screen]} screen.`,'ACCESS_DENIED',403);
  }

  // Basket 2603's calendar, as resource_capacity.load adds it: the Release agent's sample calendar, which puts today
  // near the end of stage 02, so the current-sprint chip, the Delayed badges and the agent agree on any date.
  let scheduleCache=null;
  const sandboxMeetings=new Map();
  const sandboxNotes=new Map();
  function sandboxSchedule(){
    const agent=window.PIPlannerReleaseAgent;if(!agent?.sandboxCalendars)return undefined;
    const now=new Date(),today=new Date(Date.UTC(now.getFullYear(),now.getMonth(),now.getDate())),stamp=today.toISOString()+stable(sample.resources['2603'].config.stageDays);
    if(scheduleCache?.stamp===stamp)return copy(scheduleCache.rows);
    const weekday=new Intl.DateTimeFormat('fa-IR',{timeZone:'UTC',weekday:'long'}),iso=day=>day.toISOString().slice(0,10);
    const rows=agent.sandboxCalendars(sample.resources,today)['2603'].stages.map(s=>({startDate:agent.persianDate(s.start),startDay:weekday.format(s.start),
      endDate:agent.persianDate(s.end),endDay:weekday.format(s.end),deadline:agent.persianDate(s.deadline),deadlineDay:weekday.format(s.deadline),
      workingDays:s.workingDays,stage:s.id,stageDays:null,gregorianStart:iso(s.start),gregorianEnd:iso(s.end),gregorianSprintDay:iso(s.deadline)}));
    scheduleCache={stamp,rows};return copy(rows);
  }
  // Capacities come from the TSR snapshots wherever a basket's TSRCapacity is on (resource_capacity.effective);
  // hand-entered capacities count only for baskets where it is off.
  const manualCapacities=[];
  function sampleCalendar(team,basket,config){
    if(sample.teamGroups?.[team]!=='Test')return {stageDays:config.stageDays,workDays:config.devWorkDays};
    return {stageDays:config.testStageDays??(basket==='2603'?[0,10,10,10,9,9,9,0]:config.stageDays),
      workDays:config.testWorkDays??(basket==='2603'?57:config.devWorkDays)};
  }
  function effectiveCapacities(){
    const out=[];
    for(const [basket,state] of Object.entries(sample.resources)){
      const config=state.config;
      for(const team of sample.teams){
        const snap=state.teams[team],valid=!!(snap&&snap.resourceKey===config.resourceKeys[team]);
        const {stageDays,workDays}=sampleCalendar(team,basket,config);
        for(const technology of team==='Framework'?['java','dotnet']:['']){
          // Framework has five Java and two .NET developers: the team TSR is split 5/7 and 2/7.
          const budget=valid?snap.tsrCapacity*(team==='Framework'?{java:5/7,dotnet:2/7}[technology]:1):null;
          stageDays.forEach((days,i)=>{
            const hours=budget!=null&&days!=null&&workDays?budget*days/workDays:null;
            out.push({team,basket,sprint:`${basket}-${String(i+1).padStart(2,'0')}`,technology,hours,source:'TSRCapacity',status:hours!=null?'ready':'unknown'});
          });
        }
      }
    }
    return out;
  }
  function resourcesNow(){
    const resources=copy(sample.resources),schedule=sandboxSchedule();
    if(schedule&&resources['2603'])resources['2603'].config.schedule=schedule;
    return resources;
  }
  // GET /api/data, as the server sends it: stories with their revision, stage rules, resources and capacities.
  // Frozen Jira fixture: local Dev Stage/assignee/effort drafts cannot alter Jira sprint membership.
  const sprintPlanFixtureRows=copy(stories);
  const workspace=()=>({teams:[...sample.teams],stories:stories.filter(inScope).map(item=>({...copy(item),Revision:revisions.get(item['Issue Key'])?.revision||0})),
    resources:resourcesNow(),capacities:effectiveCapacities().filter(row=>sample.teams.includes(row.team)),dependencies:copy(sample.dependencies),
    fullView:sample.fullView,stagePlanSettings:copy(sample.stagePlanSettings),stagePlanRanges:copy(sample.stagePlanRanges),sharedStageTeams:[...sharedTeams].sort(),jiraRefreshed:Object.fromEntries(refreshedAt),
    teamGroups:copy(sample.teamGroups),teamLines:copy(sample.teamLines),lineOrder:[...sample.lineOrder]});
  // POST /api/stage-plan-ranges (stage_plan_settings.save_ranges): freeze one basket's P02, P04 and P05 ranges, or with
  // ranges null clear them; the other baskets are kept. The same refusals and messages as the server.
  const RANGED=['P02','P04','P05'],RANGE_SOURCES=['history','basket','default','admin'];
  const rangeHours=value=>typeof value==='number'&&value>=0&&value<=10000;  // NaN fails too
  function frozenRange(entry,name){
    if(!entry||typeof entry!=='object'||Array.isArray(entry)||!rangeHours(entry.lo)||!rangeHours(entry.hi)||entry.lo>=entry.hi)
      throw new Refusal(`The ${name} range needs a low below its high, from 0 to 10000 hours.`);
    if(!RANGE_SOURCES.includes(entry.source))throw new Refusal(`The ${name} range source must be history, basket, default or admin.`);
    if(!Number.isInteger(entry.sample)||entry.sample<0)throw new Refusal(`The ${name} range sample must be a whole number of 0 or more.`);
    if(!Array.isArray(entry.baskets)||!entry.baskets.every(b=>typeof b==='string'))throw new Refusal(`The ${name} range baskets must be a list of basket names.`);
    return {lo:entry.lo,hi:entry.hi,source:entry.source,sample:entry.sample,baskets:[...entry.baskets]};
  }
  function saveStagePlanRanges(body){
    body=body&&typeof body==='object'&&!Array.isArray(body)?body:{};
    const basket=typeof body.basket==='string'?body.basket.trim():'';
    if(!basket)throw new Refusal('Choose a basket first.');
    // Only an explicit null clears; a request that forgot the ranges is refused rather than taken as Recalculate.
    const clear=Object.hasOwn(body,'ranges')&&body.ranges===null,ranges=body.ranges;
    if(!clear&&(!ranges||typeof ranges!=='object'||Array.isArray(ranges)||RANGED.some(name=>ranges[name]==null)))
      throw new Refusal('Ranges must include P02, P04 and P05.');
    const all={...sample.stagePlanRanges};
    if(clear)delete all[basket];
    else all[basket]={...Object.fromEntries(RANGED.map(name=>[name,frozenRange(ranges[name],name)])),
      frozenAt:new Date().toISOString().slice(0,19)+'+00:00',frozenBy:identity.username};
    sample.stagePlanRanges=all;
    return {message:`Ranges ${clear?'cleared':'frozen'} for basket ${basket}.`,stagePlanRanges:copy(all)};
  }
  function resourceNumber(value,label,positive=false){
    if(value==null||typeof value==='boolean')throw new Refusal(label+' is missing or invalid.');
    const n=typeof value==='number'?value:typeof value==='string'&&value.trim()?Number(value.trim()):NaN;
    if(Number.isNaN(n))throw new Refusal(label+' must be numeric.');
    if(!Number.isFinite(n)||n<0||n>1000000||(positive&&n===0))throw new Refusal(label+' is out of range.');
    return n;
  }
  // POST /api/resource-config (resource_capacity.save_config): shared stage days and each team's resource issue.
  function saveResourceConfig(body){
    const basket=String(body.basket??'');
    if(!/^\d+$/.test(basket))throw new Refusal('Invalid basket.');
    const state=sample.resources[basket]||(sample.resources[basket]={config:{enabled:true,basket,devWorkDays:null,workingHour:6,stageDays:Array(8).fill(null),
      resourceKeys:{},presetResourceKeys:{},jiraResourceKeys:{},manualResourceKeys:{}},teams:{}});
    const config=copy(state.config);config.enabled=true;
    const days=resourceNumber(body.devWorkDays,'Basket development working days',true);
    const testDays=resourceNumber(body.testWorkDays??config.testWorkDays??(basket==='2603'?57:days),'Basket test working days',true);
    let stageDays=body.stageDays;
    if(!Array.isArray(stageDays)||stageDays.length!==8)throw new Refusal('Enter eight stage day values; blanks are allowed.');
    stageDays=stageDays.map(x=>x==null||x===''?null:resourceNumber(x,'Stage working days'));
    let testStageDays=body.testStageDays??config.testStageDays??(basket==='2603'?[0,10,10,10,9,9,9,0]:config.stageDays);
    if(!Array.isArray(testStageDays)||testStageDays.length!==8)throw new Refusal('Enter eight test stage day values; blanks are allowed.');
    testStageDays=testStageDays.map(x=>x==null||x===''?null:resourceNumber(x,'Test stage working days'));
    if(testStageDays.reduce((sum,x)=>sum+(x||0),0)>testDays+1e-8)throw new Refusal('Test stage working days must not exceed basket test working days.');
    if(stageDays.reduce((sum,x)=>sum+(x||0),0)>days+1e-8)throw new Refusal('Stage working days must not exceed basket development working days.');
    const updates=own(body,'resourceKeys',{});
    if(!updates||typeof updates!=='object'||Array.isArray(updates)||Object.entries(updates).some(([team,value])=>!sample.teams.includes(team)||(value&&!STORY_KEY.test(String(value).trim()))))
      throw new Refusal('Enter valid resource keys for the selected team.');
    const presets=config.presetResourceKeys||{},found=config.jiraResourceKeys||{},manual={...(config.manualResourceKeys||{})};let keys={...(config.resourceKeys||{})};
    for(const [team,raw] of Object.entries(updates)){
      const value=String(raw||'').trim().toUpperCase();
      // A key other than Jira's (or the catalog's) is chosen by hand and wins; empty or that key goes back to it.
      if(value&&value!==(found[team]||presets[team]))manual[team]=value;else delete manual[team];
      keys[team]=value;
    }
    keys={...keys,...presets,...found,...manual};
    Object.assign(config,{devWorkDays:days,testWorkDays:testDays,stageDays,testStageDays,resourceKeys:Object.fromEntries(Object.entries(keys).filter(([team,value])=>sample.teams.includes(team)&&value)),manualResourceKeys:manual});
    state.config=config;
  }
  function refreshResources(body){
    const team=body.team,basket=String(body.basket??''),state=sample.resources[basket];
    try{
      if(!sample.teams.includes(team)||!/^\d+$/.test(basket))throw new Refusal('Select a valid Basket and Team for resource refresh.');
      const snap=state?.teams[team],label=basketLabels[basket]||basket;
      if(!snap)throw new Refusal(`No Team issue for ${teamPrefix}${team} was found in Jira with issuetype = Team AND Basket = "${label}". Enter its key in Settings → Resource capacity.`);
      snap.importedAt=new Date().toISOString().slice(0,19).replace('T',' ');
      state.config.resourceKeys[team]=state.config.resourceKeys[team]||snap.resourceKey;
      return {success:true,using_previous_snapshot:false,count:snap.people.length,warnings:[...snap.warnings],
        message:`Imported ${snap.people.length} resources for ${team}. TSRCapacity: ${snap.tsrCapacity}h.`};
    }catch(error){
      if(!(error instanceof Refusal))throw error;
      return {success:false,using_previous_snapshot:!!state?.teams[team],error:error.message,code:error.code||'RESOURCE_VALIDATION_ERROR'};
    }
  }

  // Refresh Jira (jira_routes.py preview + import): the fictional Jira's stories for the team and basket are imported
  // again; local Dev Stage drafts and queued field edits are kept, as a real refresh keeps them.
  const imported=new Map(stories.map(item=>[item['Issue Key'],copy({...item,Description:undefined})]));
  const fromJira=key=>({...copy(imported.get(key)),...copy(jiraIssues.get(key))});
  function keepPending(old,incoming){
    const queued={...(old['Jira Values']||{})},kept={};
    for(const label of Object.keys(queued)){
      if(!Object.hasOwn(EDITABLE,label))continue;
      const fresh=fieldValue(incoming,label),local=fieldValue(old,label);
      if(same(label,fresh,local))continue;
      kept[label]=fresh;assign(incoming,label,local);
    }
    incoming['Jira Values']=kept;
    return incoming;
  }
  async function previewImport(body){
    const team=body.team;
    if(!sample.teams.includes(team))throw jiraFail('Select a team before refreshing Jira.');
    await later(body.refresh?350:600);
    const basket=String(body.basket||''),keys=stories.filter(item=>item.Team===team&&imported.has(item['Issue Key'])&&(!basket||item.Basket===basket)).map(item=>item['Issue Key']);
    const rows=keys.map(fromJira);
    jiraConfig={teamScope:'all-teams-selected-v1',schemaVersion:2,mapping:copy(body.mapping||session.mapping),linkRules:copy(body.linkRules||{}),jql:String(body.jql||'')};
    previewState={id:token(),created:Date.now(),team,basket,keys};
    return {departureCount:0,departures:[],dependencyCount:sample.dependencies.length,dependencyWarnings:[],previewId:previewState.id,count:rows.length,
      matched:rows.length,errorCount:0,errors:[],sample:rows.slice(0,15),baskets:[...new Set(rows.map(row=>row.Basket))].sort(),
      missingEstimates:rows.filter(row=>row['Dev Time']==null).length,changes:new Set(rows.map(row=>row.Change).filter(Boolean)).size,
      message:'Preview ready. No stories have been saved.'};
  }
  async function importPreview(body){
    const preview=previewState;
    if(!preview||body.previewId!==preview.id||Date.now()-preview.created>600000)throw jiraFail('Preview expired. Preview the Jira stories again before importing.');
    let preserved=0;
    for(const key of preview.keys){
      const old=findStory(key),row=fromJira(key);
      if(Object.hasOwn(old,'Planning Locked'))row['Planning Locked']=old['Planning Locked'];
      if(Object.keys(old['Jira Values']||{}).length)keepPending(old,row);
      if(old['Local Dev Stage']){
        Object.assign(row,{'Jira Dev Stage':row['Dev Stage'],'Dev Stage':old['Dev Stage'],'Local Dev Stage':true,'Stage Draft Version':own(old,'Stage Draft Version',0),
          'Jira Stage Values':{'Analysis Stage':own(row,'Analysis Stage',''),'UX Stage':own(row,'UX Stage',''),'Test Stage':own(row,'Test Stage','')}});
        // Keep local values only for stages the planner manages; others come fresh from Jira.
        const managed=managedStages(stageRules());
        for(const label of ['Analysis Stage','UX Stage','Test Stage'])if(Object.hasOwn(old,label)&&managed.includes(label))row[label]=old[label];
        preserved++;
      }
      commit(old,validate(row),'jira_refresh');
    }
    previewState=null;
    const resources=refreshResources({team:preview.team,basket:preview.basket});
    const count=preview.keys.length,dependencies=sample.dependencies.length;
    return {success:true,partial:!resources.success,connected:true,jira:{success:true},stories:{success:true,count},
      dependencies:{success:true,count:dependencies,warnings:[]},changes:{success:true,warnings:[]},reopens:{success:true,warnings:[]},reconciliation:{success:true,warnings:[]},
      resources,warnings:resources.success?[]:['Resource refresh failed; previous resource data was not changed. '+resources.error],
      message:`Imported ${count} Jira Stories and ${dependencies} dependency records. Preserved ${preserved} local sprint edits. Removed 0 stories with confirmed basket changes from active planning; local descriptions and archived drafts were kept.`,
      baskets:[...new Set(preview.keys.map(key=>findStory(key).Basket))].sort()};
  }

  // POST /api/story: a story added by hand. It is not an imported Jira Story, so it cannot be applied.
  function addStory(body){
    const d=validate(body);
    if(!inScope(d))throw new Refusal('Select a configured team before adding a story.');
    d.Predecessor='';d.Successor='';
    if(findStory(d['Issue Key']))throw new Refusal('That issue key already exists.');
    stories.push({...d,Description:''});
    for(const field of HISTORY_FIELDS){const value=historyValue(d,field);if(value!==null)remember(d['Issue Key'],field,null,value,'create','initial');}
    bump(d['Issue Key']);
    return {message:'Saved'};
  }
  // POST /api/stages/clear: queue clearing every managed stage of a team's basket.
  function clearStages(body){
    if(!sample.teams.includes(body.team)||typeof body.basket!=='string'||!/^\d+$/.test(body.basket))throw new Refusal('Select a valid team and basket.');
    const cleared=stagePlan('',stageRules());let count=0;
    for(const item of stories){
      if(item.Team!==body.team||item.Basket!==body.basket||!Object.keys(cleared).some(label=>item[label]))continue;
      const d=copy(item);
      if(!d['Local Dev Stage']){d['Jira Dev Stage']=own(d,'Dev Stage','');d['Jira Stage Values']={'Analysis Stage':own(d,'Analysis Stage',''),'UX Stage':own(d,'UX Stage',''),'Test Stage':own(d,'Test Stage','')};}
      Object.assign(d,cleared,{'Local Dev Stage':true,'Stage Draft Version':own(d,'Stage Draft Version',0)+1});
      commit(item,validate(d),'clear_stages');count++;
    }
    return {message:`Cleared stages for ${count} stories. Jira changes are queued; use Apply to Jira to publish them.`,count};
  }

  // GET /api/field-history: newest first, 50 at a time (field_history.read).
  const HISTORY_READ=[...HISTORY_FIELDS,'Description','Basket Plan Status'];
  function readHistory(url){
    const key=url.searchParams.get('key')||'',field=url.searchParams.get('field')||'',raw=url.searchParams.get('before')??'0';
    if(!STORY_KEY.test(key)||!HISTORY_READ.includes(field))throw new Refusal('Choose a valid issue and field for history.');
    if(!/^\s*[+-]?\d+\s*$/.test(raw)||Number(raw)<0)throw new Refusal('Invalid history cursor.');
    const before=Number(raw),rows=history.filter(h=>h.key===key&&h.field===field&&(before===0||h.id<before)).reverse().slice(0,51);
    const entries=rows.slice(0,50).map(({key,field,...entry})=>copy(entry));
    return {key,field,entries,nextBefore:rows.length>50?entries.at(-1).id:null};
  }

  // Basket Plan Change (basket_changes.py): entry or exit notes per story and basket, with Outlook emails attached.
  const basketPlans=new Map(),basketEmails=[];
  function planIdentity(basket,story){
    if(typeof basket!=='string'||!/^\d+$/.test(basket))throw new Refusal('Select a numbered basket before saving changes.');
    if(typeof story!=='string'||!STORY_KEY.test(story))throw new Refusal('Invalid story key.');
  }
  const planEmails=(basket,story)=>basketEmails.filter(e=>e.basket===basket&&e.story===story).map(({id,name})=>({id,name}));
  function basketPlanChange(method,url,body){
    const path=url.pathname;
    if(method==='GET'&&path==='/api/basket-plan-change/email'){
      const email=basketEmails.find(e=>e.id===(url.searchParams.get('id')||''));
      if(email&&!email.content)return json({error:'This email was too large to keep in the sandbox. Attach it again.'},404);
      return email?new Response(email.content.slice(),{status:200,headers:{'Content-Type':'application/octet-stream'}}):json({error:'Email not found.'},404);
    }
    if(method==='GET'&&path==='/api/basket-plan-change'){
      const basket=url.searchParams.get('basket')||'',story=url.searchParams.get('story')||'';planIdentity(basket,story);
      const plan=basketPlans.get(basket+'|'+story);
      return json({description:findStory(story)?.Description||'',status:plan?.status||'',revision:plan?.revision||0,attachments:planEmails(basket,story)});
    }
    if(method!=='POST'||path!=='/api/basket-plan-change')return null;
    requireStory(body.story);
    const basket=body.basket,story=body.story;planIdentity(basket,story);
    const item=findStory(story);
    if(String(item.Basket??'')!==basket)throw new Refusal('Story is no longer in this basket. Refresh the view.');
    const description=body.description,status=body.status;
    if(typeof description!=='string'||chars(description)>20000)throw new Refusal('Description must be text up to 20,000 characters.');
    if(!['','in','out'].includes(status))throw new Refusal('Invalid entry/exit status.');
    const plan=basketPlans.get(basket+'|'+story),revision=plan?.revision||0;
    if(body.revision!==revision)throw new Refusal('This record changed in another tab. Reopen the view before saving.');
    const emails=own(body,'attachments',[]);
    if(!Array.isArray(emails))throw new Refusal('Invalid attachments.');
    const added=[];
    for(const email of emails){
      if(!email||typeof email!=='object'||Array.isArray(email))throw new Refusal('Invalid attachment.');
      if(email.id){if(!basketEmails.some(e=>e.id===email.id&&e.basket===basket&&e.story===story))throw new Refusal('Attachment does not belong to this story.');continue;}
      const name=own(email,'name','');
      if(typeof name!=='string'||chars(name)>255||!name.toLowerCase().endsWith('.msg')||/[\\/]/.test(name))throw new Refusal('Choose an Outlook .msg file.');
      let content;
      try{const text=String(email.content??'');if(!/^[A-Za-z0-9+/]*={0,2}$/.test(text)||text.length%4)throw Error();content=Uint8Array.from(atob(text),c=>c.charCodeAt(0));}
      catch{throw new Refusal('Invalid email data.');}
      if(content.length<8||content.length>10*1024*1024||![0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1].every((b,i)=>content[i]===b))throw new Refusal('Choose a valid .msg file up to 10 MB.');
      added.push({id:token().replace(/[-_]/g,'').slice(0,32).toLowerCase(),basket,story,name,content});
    }
    if(!plan||plan.status!==status)remember(story,'Basket Plan Status',plan?plan.status:null,status,'basket_plan',plan?'change':'initial');
    basketPlans.set(basket+'|'+story,{status,revision:revision+1});
    if(item.Description!==description){remember(story,'Description',item.Description??null,description,'basket_plan');item.Description=description;}
    basketEmails.push(...added);
    // Emails are append-only so a stale page cannot remove a previously saved file.
    return json({revision:revision+1,attachments:planEmails(basket,story)});
  }

  // GET /api/issues/KEY/preview reads the issue from Jira, so it shows what Jira holds, not the planner's draft.
  // Any sample issue: a story, a backlog story, a Change or a bug.
  function jiraPreview(key){
    const view=sandboxIssue(key.toUpperCase());if(!view)return null;
    const p=view.planning;
    return {key:view.key,summary:view.summary,description:view.description,status:view.status,assignee:view.assignee?.name||'',reporter:view.reporter?.name||'',
      sprint:p.devStage,businessService:p.businessService,devTime:p.devTime===''?null:Number(p.devTime),labels:[...p.labels],created:view.created,updated:view.updated};
  }

  // ---- Starting state: each sample story as it stood after its first Jira refresh, then a few later changes -------
  // The first import leaves revision 1 and an "initial" history entry per field; the changes teammates made since
  // give the field history something to show.
  const release={version:'sandbox',name:'Sandbox mode',releaseDate:''};
  (()=>{
    const nina={username:'nina.brooks',displayName:'Nina Brooks'},jordan={username:'jordan.lee',displayName:'Jordan Lee'},
      sam={username:'sam.taylor',displayName:'Sam Taylor'},liam={username:'liam.chen',displayName:'Liam Chen'};
    const changes=[['DEMO-102','Priority','Medium',jordan,'jira_refresh',6,11],['DEMO-102','Dev Time',32,sam,'jira_refresh',4,14],
      ['DEMO-104','Dev Time',40,sam,'jira_refresh',2,9],['PAY-102','Status','Open',liam,'jira_refresh',3,15],['MOB-104','Planning Locked',null,sam,'planner_edit',1,10]];
    const first=new Map(changes.map(([key,field,before])=>[key+'|'+field,before])),imported=daysAgo(21,8);
    for(const item of stories){
      const key=item['Issue Key'];
      for(const field of HISTORY_FIELDS){
        const value=first.has(key+'|'+field)?first.get(key+'|'+field):historyValue(item,field);
        if(value!==null)remember(key,field,null,value,'jira_refresh','initial',imported,nina);
      }
      bump(key,nina,imported);
    }
    for(const [key,field,before,actor,source,days,hour] of changes){
      const at=daysAgo(days,hour);remember(key,field,before,historyValue(findStory(key),field),source,'change',at,actor);bump(key,actor,at);
    }
    // Two changes waiting for Apply to Jira: a teammate's Dev Stage draft and a queued priority.
    // Sample data only: the Analysis, UX and Test stages a planner would send with it, inside the limits.
    saveStage(findStory('MOB-103'),{stage:'2604-04',activities:{'Analysis Stage':'2604-03','UX Stage':'2604-03','Test Stage':'2604-05'}},liam,daysAgo(1,15));
    saveEdit({key:'DEMO-303',field:'Priority',value:'Medium'},jordan,daysAgo(0,9));
  })();
  // The Release agent reads the sample's capacities: the same ones /api/data sends.
  Object.defineProperty(sample,'capacities',{get:()=>effectiveCapacities().filter(row=>sample.teams.includes(row.team))});

  // ---- One sandbox per browser ---------------------------------------------------------------------------------------
  // What the server would keep is kept in this browser's localStorage, so every sandbox page and tab sees the same
  // sandbox: a story page shows the planner's drafts, and going back to the planner keeps every edit. Each request
  // first reads what another tab saved; each write saves. Reset sandbox (in the chip) starts again from the sample,
  // and so does a sandbox nobody used for 12 hours or one saved by an older version of this file.
  const SANDBOX_STATE='pi-planner-sandbox',SANDBOX_STAMP='pi-planner-sandbox.stamp',STATE_VERSION=5,STATE_IDLE=12*3600e3;
  const keepers=new Map(),pristineModules={};let stamp='',restored=null;
  const bytesOut=bytes=>{let text='';for(let i=0;i<bytes.length;i+=0x8000)text+=String.fromCharCode(...bytes.subarray(i,i+0x8000));return btoa(text);};
  const refill=(map,entries)=>{map.clear();entries.forEach(([key,value])=>map.set(key,value));};
  function stateNow(emails=true){
    return {version:STATE_VERSION,savedAt:Date.now(),identity:identity.username,stories,fullView:sample.fullView,stagePlanSettings:sample.stagePlanSettings,
      stagePlanRanges:sample.stagePlanRanges,resources:sample.resources,jira:[...jiraIssues],revisions:[...revisions],history,historyId,writeConfig,jiraConfig,applied:[...appliedKeys],
      capacities:manualCapacities,bugs:[...savedBugs],batches:[...batches],issueCounter,plans:[...basketPlans],refreshed:[...refreshedAt],
      // A large Outlook file may not fit; the record is kept without it.
      emails:basketEmails.map(e=>({...e,content:emails&&e.content?bytesOut(e.content):null})),
      // A standalone page may not load every module; preserve the parts it did not load.
      modules:{...(restored?.modules||{}),...Object.fromEntries([...keepers].map(([name,keeper])=>[name,keeper.save()]))}};
  }
  const pristine=JSON.stringify(stateNow());
  function restoreState(saved){
    stories.splice(0,stories.length,...saved.stories);
    Object.assign(sample,{fullView:saved.fullView,resources:saved.resources,stagePlanSettings:saved.stagePlanSettings||{settings:null,updatedAt:null,updatedBy:null},
      stagePlanRanges:saved.stagePlanRanges||{}});
    refill(jiraIssues,saved.jira);refill(revisions,saved.revisions);history.splice(0,history.length,...saved.history);historyId=saved.historyId;
    writeConfig=saved.writeConfig;jiraConfig=saved.jiraConfig;appliedKeys.clear();saved.applied.forEach(key=>appliedKeys.add(key));
    manualCapacities.splice(0,manualCapacities.length,...saved.capacities);
    refill(savedBugs,saved.bugs);refill(batches,saved.batches);issueCounter=saved.issueCounter;refill(basketPlans,saved.plans);
    refill(refreshedAt,saved.refreshed||[]);
    basketEmails.splice(0,basketEmails.length,...saved.emails.map(e=>({...e,content:e.content==null?null:Uint8Array.from(atob(e.content),c=>c.charCodeAt(0))})));
    setIdentity(saved.identity);scheduleCache=null;restored=saved;
    for(const [name,keeper] of keepers)keeper.load(JSON.parse(JSON.stringify(saved.modules?.[name]??pristineModules[name])));
  }
  function savedState(){
    try{const saved=JSON.parse(browserStorage.getItem(SANDBOX_STATE)||'null');
      return saved?.version===STATE_VERSION&&Date.now()-saved.savedAt<STATE_IDLE?saved:null;}catch{return null;}
  }
  function syncState(){
    if(!browserStorage)return;
    let current;try{current=browserStorage.getItem(SANDBOX_STAMP)||'';}catch{return;}
    if(current===stamp)return;
    // Another tab saved, or reset the sandbox; an unused, outdated or damaged sandbox starts from the sample.
    const fresh=()=>restoreState({...JSON.parse(pristine),modules:{}}),saved=savedState();
    try{if(saved)restoreState(saved);else fresh();}catch{fresh();}
    stamp=current;
  }
  function saveState(){
    if(!browserStorage)return;
    const next=Date.now().toString(36)+Math.random().toString(36).slice(2,8);
    for(const emails of [true,false]){
      try{browserStorage.setItem(SANDBOX_STATE,JSON.stringify(stateNow(emails)));browserStorage.setItem(SANDBOX_STAMP,next);stamp=next;return;}
      catch{/* too large for the browser's storage: try without email files, then keep it in this tab only */}
    }
  }
  // A sandbox module (demo-access.js) keeps its own part of the state: save() returns plain data, load(data) takes it back.
  function keep(name,keeper){
    pristineModules[name]=JSON.parse(JSON.stringify(keeper.save()));keepers.set(name,keeper);
    const part=restored?.modules?.[name];if(part!==undefined)keeper.load(JSON.parse(JSON.stringify(part)));
  }
  function resetSandbox(){
    if(browserStorage)try{browserStorage.removeItem(SANDBOX_STATE);browserStorage.setItem(SANDBOX_STAMP,'reset-'+Date.now().toString(36));preferences.clear();}catch{}
    location.reload();
  }
  function signInAs(username){
    const found=signedIn(username);if(!found)return;
    syncState();setIdentity(found[0]);
    if(browserStorage)try{browserStorage.setItem(SANDBOX_USER_KEY,found[0]);}catch{}
    saveState();location.reload();
  }
  syncState();
  // Honor the persona chosen on /login.html (written to the unwrapped browserStorage before redirecting here).
  if(browserStorage){
    try{
      const chosen=browserStorage.getItem(SANDBOX_USER_KEY);
      const found=chosen&&signedIn(chosen);
      if(found&&found[0]!==identity.username){setIdentity(found[0]);saveState();}
    }catch{}
  }

  const answer=async(input,options={})=>{
    const url=new URL(typeof input==='string'||input instanceof URL?input:input.url,location.href);
    if(!url.pathname.startsWith('/api/'))return liveFetch(input,options);
    const method=(options.method||input.method||'GET').toUpperCase(),body=readBody(options);
    try{return await route(method,url,body,options);}
    catch(error){if(error instanceof Refusal)return refusalReply(error);throw error;}
  };
  // Story edits that check the revision the page loaded (server.py STORY_EDITS).
  const STORY_EDITS=['/api/stage','/api/field-edit','/api/description'];
  // Basket balance treemap (basket_balance.py): made-up teams, capacities and Dev Time covering every colour.
  const sandboxBalance=new Map();
  // Made-up lines (Trending → lines): each line's teams are drawn in their own box.
  const sandboxLines=[{name:'Platform',teams:['Framework','A-Platform','PlatformTest']},{name:'Payments',teams:['Payments','A-Payments','PaymentsTest']},
    {name:'Channels',teams:['WebPortal','MobileApp','ApiGateway','BackOffice']},{name:'Data',teams:['Analytics','DataTest']}];
  function demoBalance(basket){
    const rows=[['Framework',2400,2150,38,2],['A-Platform',920,760,12,0],['PlatformTest',840,590,10,0],
      ['Payments',1800,2380,31,0],['A-Payments',760,812,12,1],['PaymentsTest',680,450,8,0],
      ['WebPortal',1300,640,14,3],['MobileApp',1500,1420,22,1],['ApiGateway',480,null,7,0],['BackOffice',1100,1290,19,0],
      ['Analytics',880,620,11,0],['DataTest',520,0,0,0]];
    return {basket,basketLabel:basketLabels[basket]||`${basket} (ASSET-${1000+Number(basket)%1000})`,refreshedAt:new Date().toISOString(),refreshedBy:'Sandbox User',seconds:94,jiraRequests:7,pageSize:100,pauseSeconds:2,
      storyCount:rows.reduce((a,r)=>a+r[3],0),skipped:0,cancelled:2,
      teams:rows.map(([team,cap,dev,count,missing])=>({team,name:teamPrefix+team,capacityHours:dev===null?null:cap,devTimeHours:dev===null?cap*1.1:dev,storyCount:count,missingDevTime:missing,
        capacitySource:'TSRCapacity',unknownSprints:dev===null?8:0,teamIssue:'',warning:dev===null?`No Team issue for ${teamPrefix}${team} in basket ${basket}.`:''}))};
  }
  async function route(method,url,body,options){
    const path=url.pathname;
    if(method==='POST'&&path==='/api/jira/story-bugs'){
      const fixtures={
        // Framework 2603 samples
        'DEMO-202':{status:'Reopen',bugs:[
          {key:'DEMO-902',severity:'Minor',priority:'Urgent',status:'Ready to Test',relations:['relates to']},
        ]},
        'DEMO-203':{status:'Reopen',bugs:[
          {key:'DEMO-903',severity:'Critical',priority:null,status:'Open',relations:['relates to']},
          {key:'DEMO-905',severity:'Blocker',priority:'High',status:'Closed',relations:['is blocked by']},
        ]},
        'DEMO-402':{status:'Reopen',bugs:[
          {key:'DEMO-906',severity:'Destructive',priority:'Low',status:'Rejected',relations:['is blocked by']},
          {key:'DEMO-907',severity:'Blocker',priority:'High',status:'Cancelled',relations:['relates to']},
          {key:'DEMO-908',severity:'Minor',priority:'Normal',status:'Open',relations:['relates to']},
        ]},
        'DEMO-104':{status:'Open',bugs:[
          {key:'DEMO-904',severity:'Major',priority:'Normal',status:'Ready to Test',relations:['relates to']},
        ]},
        // Payments 2603 samples
        'PAY-103':{status:'Reopen',bugs:[
          {key:'PAY-901',severity:'Critical',priority:'High',status:'Closed',relations:['relates to']},
          {key:'PAY-902',severity:'Destructive',priority:'Low',status:'Open',relations:['is blocked by']},
        ]},
        'PAY-104':{status:'Reopen',bugs:[
          {key:'PAY-903',severity:'Minor',priority:'Urgent',status:'Closed',relations:['is blocked by']},
          {key:'PAY-904',severity:'Blocker',priority:'Urgent',status:'Open',relations:['blocks']},
        ]},
        'PAY-202':{status:'Reopen',bugs:[
          {key:'PAY-905',severity:'Minor',priority:'Normal',status:'Open',relations:['relates to']},
        ]},
        'PAY-301':{status:'Reopen',bugs:[
          {key:'PAY-906',severity:'Critical',priority:'High',status:'Closed',relations:['relates to']},
        ],unverifiedLinks:['PAY-999']},
      };
      return json({stories:(Array.isArray(body.keys)?body.keys:[]).filter(key=>typeof key==='string').map(key=>({key,...(fixtures[key]||{status:'Open',bugs:[]})})),sandbox:true});
    }
    if(method==='GET'&&path==='/api/basket-balance'){const basket=url.searchParams.get('basket')||'';return json({basket,snapshot:sandboxBalance.get(basket)||null,lines:sandboxLines});}
    if(method==='POST'&&path==='/api/jira/basket-balance'){
      await later(1500);const snapshot=demoBalance(String(body.basket||''));sandboxBalance.set(snapshot.basket,snapshot);
      return json({success:true,snapshot,lines:sandboxLines,message:`Basket ${snapshot.basket} balance refreshed. Sandbox: made-up numbers; nothing was read from Jira.`});
    }
    if(path==='/api/health')return json({ok:true,version:release.version,database:'ok'});
    if(path==='/api/version')return json({...release,port:location.port});
    // The Access screen's Server tab: the sandbox is not a server, so it says so instead of showing one.
    if(method==='GET'&&path==='/api/ops/status')return json({
      readiness:[{id:'sandbox',status:'warn',title:'Sandbox: this is not a server',detail:'On a real server this tab shows its readiness, the Jira traffic switch and protection events. Nothing here is sent to Jira or the server.'}],
      jira:{mode:'on',modeLabel:'Jira traffic on',modeBy:'',modeAt:'',stopFile:false,inFlight:0,activeJobs:0,jiraRateLimit:null,cooldowns:[],
        circuit:{state:'closed',secondsLeft:0},counts:{admitted:0,denied:{},rateLimited:0,outages:0},limits:{maxJobs:6}},
      server:{version:release.version,name:release.name,shared:false,publicUrl:'',listening:'',startedAt:'',sessions:1},
      backups:{state:'off'},events:[]});
    if(method==='POST'&&path==='/api/ops/jira-traffic')throw new Refusal('The Jira traffic switch belongs to the real server. The sandbox never sends anything to Jira.');
    if(method==='POST'&&path==='/api/access/admin/sign-out'){
      const username=String(body.username||'').trim();
      if(!username)throw new Refusal('Choose a person to sign out.');
      return json({message:`${username} was signed out of 0 sessions. (Sandbox: no one else is signed in here.)`,ended:0});
    }
    if(method==='POST'&&path==='/api/jira/status')return json(jiraStatus());
    if(method==='POST'&&path==='/api/jira/connect'){
      await later(300);
      const requested=String(body?.username||'').trim();
      const found=requested&&signedIn(requested);
      if(found){
        setIdentity(found[0]);
        if(browserStorage)try{browserStorage.setItem(SANDBOX_USER_KEY,found[0]);}catch{}
        saveState();
      }
      return json({...jiraStatus(),redirect:'choose-team.html?sandbox=1',message:'Jira connection successful.'});
    }
    if(method==='POST'&&path==='/api/jira/disconnect')throw new Refusal('The sandbox stays signed in to its fictional Jira, so there is nothing to disconnect. Sign in with Jira to leave the sandbox.');
    // Sprint Planning uses explicit numeric Sprint IDs, including past/current/future samples.
    if(method==='POST'&&path==='/api/jira/sprint-plan'){
      await later(250);
      const team=String(body.team||''),basket=String(body.basket||'2603'),allResources=resourcesNow();
      const cfg=allResources[basket]?.config;
      const sprints=Array.from({length:8},(_,i)=>{
        const stage=`${basket}-${String(i+1).padStart(2,'0')}`,row=cfg?.schedule?.find(r=>r.stage===stage);
        const start=row?.gregorianStart||'',end=row?.gregorianEnd||'',today=new Date().toISOString().slice(0,10);
        return {id:Number(basket)*100+i+1,name:`${team} ${stage}`,state:end&&end<today?'closed':start&&start<=today?'active':'future',
          startDate:start,endDate:end,boardName:team,boardId:800};
      });
      const selected=body.sprint?sprints.find(s=>String(s.id)===String(body.sprint)):sprints.find(s=>s.state==='active')||sprints[0];
      if(!selected)throw new Refusal('Choose a listed Jira sprint.');
      const rows=sprintPlanFixtureRows.filter(s=>s.Team===team&&(s['Sprint IDs']||[]).includes(selected.id)).map(copy);
      const members=allResources[basket]?.teams?.[team]?.people||[];
      [null,6,0].forEach((hours,i)=>{const p=members[i%Math.max(1,members.length)];rows.push({
        'Issue Key':`SBUG-${selected.id*10+i}`,'Issue Type':'Bug',Summary:['Account balance does not refresh after a transfer','Excel export omits the final transaction row','Duplicate notification appears after a payment'][i],
        Team:team,Status:'Open','Dev Time':hours,'Assignee ID':p?.id||'',Assignee:p?.name||'',Labels:[i%2?'dotnet':'java'],'Sprint IDs':[selected.id]});});
      return json({success:true,team,sprints,selectedSprint:selected,issues:rows,
        warnings:['Fictional Jira Sprint membership and bug estimates.'],fetchedAt:new Date().toISOString()});
    }
    // Sprint bugs (sprint-bugs.js): made-up sprints and bugs for the selected team; nothing is read from Jira.
    if(method==='POST'&&path==='/api/jira/sprint-bugs'){
      await later(400);const team=String(body?.team||'');if(!team)throw new Refusal('Select a team first.');
      const stages=['2603-02','2603-01','2602-08','2602-07','2602-06'],seed=[...team].reduce((a,c)=>a+c.charCodeAt(0),0);
      const sprints=stages.map((stage,i)=>{const end=new Date(Date.UTC(2026,10,10-14*i)),begin=new Date(end-13*86400000);
        return {id:9000+(seed%50)*10+i,name:`${team}-${stage}`,state:i?'closed':'active',startDate:begin.toISOString().slice(0,10),endDate:end.toISOString().slice(0,10),
          completeDate:i?end.toISOString().slice(0,10):'',boardId:800+seed%50,boardName:team,teamIssues:20-i};});
      if(body.allocationStage!=null){
        const stage=String(body.allocationStage),idx=Number(stage.split('-')[1])-1;
        if(!new RegExp('^'+String(body.basket)+'-0[1-6]$').test(stage))throw new Refusal('Select a valid sprint capacity card.');
        const snap=sample.resources[String(body.basket)]?.teams[team],cfg=sample.resources[String(body.basket)]?.config;
        const calendar=cfg&&sampleCalendar(team,String(body.basket),cfg);
        const capacity=snap&&calendar?.workDays&&calendar.stageDays[idx]!=null?snap.tsrCapacity/.7*calendar.stageDays[idx]/calendar.workDays:null;
        const groups=[{type:'Story',hours:[64,176,88,48,0,0][idx],missing:idx===1?1:0,count:idx<4?3:0},
          {type:'Bug',hours:[18,30,12,6,0,0][idx],missing:0,count:idx<4?3:0},
          {type:'Buffer',hours:idx<4?20:0,missing:0,count:idx<4?1:0,source:'worklogs'}];
        const allocation={effortField:teamWorkloadFields(sample.teamGroups?.[team]).time,groups,total:groups.reduce((n,g)=>n+g.hours,0),missing:groups.reduce((n,g)=>n+g.missing,0),truncated:false,
          capacity,basketCapacity:snap?snap.tsrCapacity/.7:null,reserves:capacity==null?{}:{TSRCapacity:capacity*.7,BasketBugCapacity:capacity*.2,BugCapacity:0,BufferCapacity:capacity*.1},warnings:['Fictional sandbox sprint allocation.']};
        return json({success:true,team,basket:String(body.basket),stage,sprints:[{id:10000+idx,name:team+'-'+stage}],sprintIds:[10000+idx],allocation});
      }
      const wanted=body?.sprint??'active',chosen=wanted==='active'?sprints.filter(s=>s.state==='active'):sprints.filter(s=>String(s.id)===String(wanted));
      if(!chosen.length)throw new Refusal("Choose the active sprint or one of this team's previous sprints.");
      const s=chosen[0],index=sprints.indexOf(s),n=(seed+index*3)%8+(team==='ApiGateway'&&!index?-99:0);
      const titles=['Login page freezes after a wrong password','Transfer receipt shows the wrong date','Balance does not refresh after payment',
        'Export to Excel drops the last row','Notification sent twice for one transfer','Search ignores Persian digits',
        'Session ends while filling the form','Report totals differ from the list','Card limit message is cut off'];
      const statuses=index?[['Done','done'],['Done','done'],['Closed','done'],['In Progress','indeterminate']]:[['Open','new'],['In Progress','indeterminate'],['Ready to Test','indeterminate'],['Done','done']];
      const priorities=['Highest','High','Medium','Low'];
      const bugs=Array.from({length:Math.max(0,n)},(_,i)=>{const[status,statusCategory]=statuses[i%statuses.length];return {key:`${team.slice(0,3).toUpperCase()}BUG-${101+index*20+i}`,
        summary:titles[(i+index)%titles.length],status,statusCategory,priority:priorities[Math.min(3,Math.floor(i/2))],severity:['Critical','Major','Minor'][i%3],
        assignee:['Maya Patel','Liam Chen','','Nina Brooks'][i%4],created:s.startDate,sprints:[s.name]};});
      let allocation;
      if(body.includeAllocation){
        const snap=sample.resources[String(body.basket)]?.teams[team],config=sample.resources[String(body.basket)]?.config;
        const total=snap?snap.tsrCapacity/.7:null,ratio=config?.devWorkDays?10/config.devWorkDays:0;
        const groups=[{type:'Story',hours:72+index*8,count:4,missing:0},{type:'Bug',hours:Math.max(0,bugs.length-1)*6,count:bugs.length,missing:bugs.length?1:0},{type:'Buffer',hours:20,count:1,missing:0,source:'worklogs'}];
        allocation={effortField:'Dev Time',groups,total:groups.reduce((n,g)=>n+g.hours,0),missing:groups.reduce((n,g)=>n+g.missing,0),counted:groups.reduce((n,g)=>n+g.count,0),truncated:false,
          capacity:total!=null&&ratio?total*ratio:null,basketCapacity:total,reserves:total!=null&&ratio?{TSRCapacity:total*.7*ratio,BasketBugCapacity:total*.2*ratio,BugCapacity:0,BufferCapacity:total*.1*ratio}:{},
          warnings:['Fictional sandbox allocation; this sample sprint has 10 working days.']};
      }
      return json({success:true,team,sprints,warnings:[],sprint:wanted==='active'?'active':s.id,sprintIds:[s.id],bugs,total:bugs.length,truncated:false,severity:true,allocation,
        message:`Sandbox: ${bugs.length} made-up bugs for ${teamPrefix}${team} in ${s.name}; nothing was read from Jira.`});
    }
    if(path==='/api/data')return json(workspace());
    if(path==='/api/teams')return json({teams:[...sample.teams],groups:copy(sample.teamGroups),lines:copy(sample.teamLines),lineOrder:[...sample.lineOrder],saved:[...new Set([...refreshedAt.keys(),...stories.filter(inScope).map(s=>s.Team+'|'+s.Basket)])].sort()});
    if(method==='GET'&&path==='/api/field-history')return json(readHistory(url));
    const page=path.match(/^\/api\/issues\/([^/]+)\/(view|dependencies)$/);
    if(page){
      const key=decodeURIComponent(page[1]).toUpperCase(),found=page[2]==='view'?sandboxIssue(key):sandboxDependencies(key);
      return found?json(found):json({error:`${key} isn’t in this sandbox. Try DEMO-102, PAY-102 or the Change DEMO-100.`,code:'JIRA_NOT_FOUND'},404);
    }
    if(method==='POST'&&path==='/api/outlook/status')return json({available:false,code:'SANDBOX',reason:'Outlook search is off in the sandbox, so your real mailbox is never read.'});
    if(method==='POST'&&path==='/api/outlook/related'){
      const key=String(body.issueKey??'').trim().slice(0,100).toUpperCase();
      if(!STORY_KEY.test(key))throw new Refusal('Enter a valid Jira issue key.');
      return json({emails:Object.values(sampleEmails).flat().filter(e=>e.jiraKeys.includes(key)).sort((a,b)=>b.receivedDate.localeCompare(a.receivedDate))});
    }
    const issue=path.match(/^\/api\/issues\/([^/]+)\/preview$/);
    if(issue){
      const key=decodeURIComponent(issue[1]).toUpperCase(),found=jiraPreview(key);
      if(!found)throw jiraFail(`The requested Jira REST endpoint was not found. (Sandbox: ${key} isn’t a sample issue.)`,'JIRA_NOT_FOUND',404);
      return json(found);
    }
    if(method==='POST'&&(path==='/api/stage'||path==='/api/field-edit')&&body.actingTeam){
      // Shared-stage teams may plan and edit each other's Stories; other teams may not.
      const owner=findStory(body.key);
      if(!owner)throw new Refusal('Story not found. Refresh Jira and try again.');
      if(!sharesStages(body.actingTeam,owner.Team))throw new Refusal(`${teamPrefix}${body.actingTeam} can't edit this team's stories.`);
    }
    if(method==='POST'&&STORY_EDITS.includes(path)){requireStory(body.key);checkRevision(body.key,body.baseRevision);}
    if(method==='POST'&&path==='/api/stage'){saveStage(findStory(body.key),body);return json(saved(body.key));}
    if(method==='POST'&&path==='/api/field-edit'){
      const row=saveEdit(body);
      return json({message:Object.keys(row['Jira Values']||{}).length?'Edit saved locally. Jira has not been changed.':'Saved.',story:row,key:body.key,revision:revisions.get(body.key)?.revision||0});
    }
    if(method==='POST'&&path==='/api/description'){
      const item=findStory(body.key),text=body.description;
      if(typeof text!=='string'||chars(text)>20000)throw new Refusal('Description must be text up to 20,000 characters.');
      if(item.Description!==text){remember(body.key,'Description',item.Description??null,text,'planner_edit');item.Description=text;bump(body.key);}
      return json(saved(body.key));
    }
    if(method==='POST'&&path==='/api/pending/discard')return json(discard(body));
    if(method==='POST'&&path==='/api/stages/clear')return json(clearStages(body));
    if(method==='POST'&&path==='/api/story')return json(addStory(body));
    if(method==='POST'&&path==='/api/view-settings'){
      if(typeof body.fullView!=='boolean')throw new Refusal('Choose whether full view is on or off.');
      sample.fullView=body.fullView;
      return json({message:body.fullView?'Full view turned on. Refresh Jira to load other teams’ stories.':'Full view turned off.',fullView:body.fullView});
    }
    if(method==='POST'&&path==='/api/stage-plan-settings'){
      // The same refusals as app/stage_plan_settings.py, through the page's own check.
      const next=window.PIPlannerStagePlanInput.settings(body.settings),problem=window.PIPlannerStagePlanInput.check(next);
      if(problem)throw new Refusal(problem);
      sample.stagePlanSettings={settings:next,updatedAt:new Date().toISOString().slice(0,19)+'+00:00',updatedBy:identity.username};
      return json({message:'Stage suggestion settings saved.',stagePlanSettings:copy(sample.stagePlanSettings)});
    }
    if(method==='POST'&&path==='/api/stage-plan-ranges')return json(saveStagePlanRanges(body));
    if(method==='POST'&&path==='/api/resource-config'){saveResourceConfig(body);return json({message:'Saved'});}
    if(path==='/api/basket-plan-change'||path.startsWith('/api/basket-plan-change/'))return basketPlanChange(method,url,body);
    if(method==='POST'&&path==='/api/jira/write-config'){
      const raw=body.mapping&&typeof body.mapping==='object'&&!Array.isArray(body.mapping)?body.mapping:{},managed=managedStages(stageRules());
      // Stages the rules skip, and UX, may stay unmapped; any field that is mapped is still validated.
      writeConfig=validateMapping(raw,['Analysis Stage','UX Stage','Dev Stage','Test Stage'].filter(label=>(managed.includes(label)&&label!=='UX Stage')||raw[label]));
      return json({message:'Stage field mappings saved. Ready to apply pending changes.',mapping:copy(writeConfig)});
    }
    if(method==='POST'&&path==='/api/jira/apply-review')return json(review(body));
    if(method==='POST'&&path==='/api/jira/apply-issue')return json(await applyIssue(body));
    if(method==='POST'&&(path==='/api/jira/apply-stage'||path==='/api/jira/apply-fields'))throw jiraFail('Reload Planner and review the batch before applying.','APPLY_REVIEW_REQUIRED',409);
    if(method==='POST'&&path==='/api/jira/stage-status'){
      // A story route on the server (check_story_access): only Stories planned here. PI Plan's own saves are
      // checked through /api/jira/pi-plan/status.
      requireStory(String(body.key||''));
      if(!STORY_KEY.test(String(body.key||'')))throw jiraFail('Invalid Story key.');
      return json({message:appliedKeys.has(body.key)?'Last combined save was verified.':'No pending Jira save for this Story.'});
    }
    if(method==='POST'&&path==='/api/jira/users'){
      // Like Jira's user search: the start of the user name, the display name or one of its words, at most 10.
      const query=String(body.query||'').trim().toLowerCase();
      if(query.length<2)return json({users:[]});
      const found=[[OWNER.username,OWNER.displayName],...Object.values(people)]
        .filter(([name,displayName])=>[name,displayName,...displayName.split(/\s+/)].some(word=>word.toLowerCase().startsWith(query)));
      return json({users:found.slice(0,10).map(([name,displayName])=>({name,displayName}))});
    }
    if(method==='POST'&&path==='/api/jira/baskets')return json({baskets:Object.entries(basketLabels).map(([basket,label])=>({basket,label})).sort((a,b)=>b.basket-a.basket),warning:''});
    if(method==='POST'&&path==='/api/jira/preview')return json(await previewImport(body));
    if(method==='POST'&&path==='/api/jira/import')return json(await importPreview(body));
    if(method==='POST'&&path==='/api/jira/refresh'){
      const preview=await previewImport({...body,refresh:true});
      const result=await importPreview({previewId:preview.previewId});
      refreshedAt.set(`${body.team}|${body.basket}`,new Date().toISOString().slice(0,19)+'+00:00');
      return json(result);
    }
    if(method==='POST'&&path==='/api/jira/refresh-all-teams'){
      // Like basket_refresh.refresh_all: every team's Stories in the basket, stored once, and the refresh time of each
      // team that owns one. The held Payments stories arrive here, as Jira's whole-basket search would bring them.
      const scope=String(body.basket??'');
      if(!/^\d+$/.test(scope))throw jiraFail('Select a basket before refreshing all teams.');
      for(const held of heldBasketStories)if(held.Basket===scope&&!stories.some(s=>s['Issue Key']===held['Issue Key']))stories.push(copy(held));
      const rows=stories.filter(s=>inScope(s)&&s.Basket===scope),byTeam={};
      for(const s of rows)byTeam[s.Team]=(byTeam[s.Team]||0)+1;
      const at=new Date().toISOString().slice(0,19)+'+00:00';
      for(const owner of Object.keys(byTeam))refreshedAt.set(`${owner}|${scope}`,at);
      return json({success:true,count:rows.length,teams:byTeam,skipped:0,removed:0,preserved:0,dependencyCount:0,warnings:[],
        message:`Refreshed ${rows.length} Stories for ${Object.keys(byTeam).length} teams in basket ${scope}. Preserved 0 local sprint edits. Removed 0 stories that left the basket.`});
    }
    if(method==='POST'&&path==='/api/jira/resources')return json(refreshResources(body));
    if(method==='POST'&&path==='/api/jira/calculator/load'){
      const basket=String(body.basket),snap=sample.resources[basket]?.teams[body.team];
      if(!snap)throw jiraFail('No sample Team capacity for this team and basket.');
      const override=calcOverrides[body.team+'|'+basket];
      const coefs=override?.coefs?{...override.coefs}:{tsr:.7,basketBug:.2,bug:0,buffer:.1};
      const basePeople=(snap.people||[]).map(p=>({resourceKey:p.resourceKey,name:p.name,plannable:override?.plannable?.[p.resourceKey]??p.plannable}));
      const baseSum=(snap.people||[]).reduce((s,p)=>s+(Number(p.plannable)||0),0);
      const nextSum=basePeople.reduce((s,p)=>s+(Number(p.plannable)||0),0);
      const total=override?.total??(baseSum>0?Math.round((snap.tsrCapacity/.7)*(nextSum/baseSum)*100)/100:snap.tsrCapacity/.7);
      const hours={tsr:Math.round(total*coefs.tsr*100)/100,basketBug:Math.round(total*coefs.basketBug*100)/100,bug:Math.round(total*coefs.bug*100)/100,buffer:Math.round(total*coefs.buffer*100)/100};
      return json({key:snap.resourceKey,team:body.team,basket,total,coefs,hours,people:basePeople});
    }
    if(method==='POST'&&path==='/api/jira/calculator/review'){
      const basket=String(body.basket),snap=sample.resources[basket]?.teams[body.team];
      if(!snap)throw jiraFail('No sample Team capacity for this team and basket.');
      const coefs=body.coefs||{};
      const names={tsr:'BasketTsr',basketBug:'BasketBug',bug:'BugResource',buffer:'BufferResource'};
      const vals=Object.keys(names).map(k=>Number(coefs[k]));
      if(vals.some(v=>!Number.isFinite(v)||v<0||v>1))throw jiraFail('Each coefficient must be between 0 and 1.');
      if(Math.abs(vals.reduce((s,v)=>s+v,0)-1)>=0.0005)throw jiraFail('Balance the coefficients to 1 before applying to Jira.');
      const override=calcOverrides[body.team+'|'+basket];
      const curCoefs=override?.coefs?{...override.coefs}:{tsr:.7,basketBug:.2,bug:0,buffer:.1};
      const resourceChanges=[],resourceUpdates={};
      if(Array.isArray(body.resources)){
        for(const r of body.resources){
          const person=(snap.people||[]).find(p=>p.resourceKey===String(r?.key||'').toUpperCase());
          if(!person)throw jiraFail(`${r?.key||'Resource'} is not a Resource subtask of ${snap.resourceKey}.`);
          const val=Number(r.plannable);
          if(!Number.isFinite(val)||val<0||val>1)throw jiraFail("Each person's Plannable must be between 0 and 1.");
          const before=override?.plannable?.[person.resourceKey]??person.plannable;
          resourceUpdates[person.resourceKey]=val;
          resourceChanges.push({key:person.resourceKey,name:person.name,field:'Plannable',before,after:val});
        }
      }
      const token='calc-'+Math.random().toString(36).slice(2);
      calcReviews.set(token,{team:body.team,basket,key:snap.resourceKey,coefs:{...coefs},resourceUpdates});
      const reply={token,key:snap.resourceKey,changes:Object.entries(names).map(([k,label])=>({field:label,before:curCoefs[k],after:Number(coefs[k])}))};
      if(resourceChanges.length)reply.resourceChanges=resourceChanges;
      return json(reply);
    }
    if(method==='POST'&&path==='/api/jira/calculator/apply'){
      const review=calcReviews.get(body.token);calcReviews.delete(body.token);
      if(!review)throw jiraFail('Review the calculator changes again before applying.','CAPACITY_REVIEW_REQUIRED',409);
      const snap=sample.resources[review.basket]?.teams[review.team];
      if(!snap)throw jiraFail('No sample Team capacity for this team and basket.');
      const id=review.team+'|'+review.basket;
      const prev=calcOverrides[id]||{};
      const nextPlannable={...(prev.plannable||{}),...review.resourceUpdates};
      const origTotal=snap.tsrCapacity/.7;
      const origSum=(snap.people||[]).reduce((s,p)=>s+(Number(p.plannable)||0),0);
      const nextSum=(snap.people||[]).reduce((s,p)=>s+(Number(nextPlannable[p.resourceKey]??p.plannable)||0),0);
      const total=origSum>0?Math.round(origTotal*nextSum/origSum*100)/100:origTotal;
      calcOverrides[id]={coefs:{...review.coefs},plannable:nextPlannable,total};
      const count=Object.keys(review.resourceUpdates).length;
      const resMsg=count?` and Plannable on ${count} ${count===1?'resource':'resources'}`:'';
      return json({success:true,message:`${review.key}: sandbox coefficients${resMsg} saved. Reload sample to verify.`});
    }
    if(method==='GET'&&path==='/api/bugs'){
      const [team,basket]=bugScope(url.searchParams.get('team'),url.searchParams.get('basket'));
      return json(savedBugs.get(`${team}|${basket}`)||{snapshot:null,fetchedAt:null});
    }
    if(method==='POST'&&path==='/api/jira/bugs'){
      let team,basket;
      try{[team,basket]=bugScope(body.team,body.basket);}catch(error){throw jiraFail(error.message);}
      if(!stories.some(item=>item.Team===team&&String(item.Basket||'')===basket))throw jiraFail('Refresh Jira first to load your Stories.','NO_STORIES');
      await later(700);
      // Only Framework's basket 2603 has sample bugs; other teams' bug lists are empty.
      const snapshot=team==='Framework'&&basket==='2603'?sampleBugSnapshot():emptyBugSnapshot(),count=Object.keys(snapshot.bugs).length;
      const result={snapshot,fetchedAt:new Date().toISOString().slice(0,19)+'Z'};
      savedBugs.set(`${team}|${basket}`,result);
      return json({...result,message:`Loaded ${count} bug${count===1?'':'s'} for ${teamPrefix}${team} in basket ${basket}. Jira has not been changed.`});
    }
    if(method==='POST'&&path==='/api/jira/cto-approval/issues')return json(sandboxApproval(body.keys));
    if(method==='POST'&&['/api/jira/cto-approval/drafts','/api/jira/cto-approval/fields','/api/jira/cto-approval/apply'].includes(path))return sandboxApprovalDraft(path,body);
    if(method==='POST'&&path==='/api/jira/report'&&body.period==='baskets'){
      // "Last 3 baskets" (assignee_report.handle_period): the sample basket 2603 report, with the earlier baskets made
      // from a share of its Stories so the per-basket columns differ.
      const one=await (await route(method,url,{...body,period:'',basket:'2603'},options)).json();
      const keep=['key','summary','status','statusCategory','assignee','devTime','storyHours','subtaskHours','loggedHours','bugs','reopenCount','change','changeSummary'];
      const slim=s=>Object.fromEntries(keep.map(k=>[k,s[k]]));
      const dates=[['2504','2025-12-22','2026-03-20'],['2601','2026-03-21','2026-06-21'],['2602','2026-06-22','2026-09-22'],['2603','2026-09-23',new Date().toISOString().slice(0,10)]];
      const baskets=dates.map(([b],n)=>{const stories=one.stories.filter((s,i)=>n===3||i%(n+2)===0).map(slim);
        return {basket:b,label:basketLabels[b]||b,stories,bugs:Object.fromEntries(Object.entries(one.bugs).filter(([k])=>stories.some(s=>s.bugs.includes(k)))),excludedBugs:0};});
      const found=baskets.reduce((a,b)=>a+b.stories.length,0);
      return json({team:one.team,basket:String(body.basket||''),period:'baskets',baskets,statuses:one.statuses,dates:dates.map(([basket,start,end])=>({basket,start,end})),
        warnings:['Sandbox: baskets 2504, 2601 and 2602 reuse a share of the sample basket 2603 stories.'],fetchedAt:one.fetchedAt,
        message:`Loaded ${found} stories for ${teamPrefix}${one.team} in baskets 2504 to 2603. Jira has not been changed.`});
    }
    if(method==='POST'&&path==='/api/jira/report'){
      // Assignee Performance Report (assignee_report.py) from the sample Stories. The sandbox has no worklogs or bug links.
      await later(500);
      const team=String(body.team||''),basket=String(body.basket||'');
      const rows=[...jiraIssues.keys()].map(fromJira).filter(row=>row.Team===team&&String(row.Basket||'')===basket);
      const dev=value=>value===''||value==null||!Number.isFinite(Number(value))?null:Number(value);
      const reportStories=rows.map(row=>({key:row['Issue Key'],summary:row.Summary||'',status:row.Status||'',statusId:'',statusCategory:/closed|done|resolved/i.test(row.Status||'')?'done':/open|to do|backlog/i.test(row.Status||'')?'new':'indeterminate',
        change:row.Change||'',changeSummary:row['Change Summary']||'',assignee:row.Assignee?{id:row['Assignee ID']||row.Assignee,name:row.Assignee}:null,devTime:dev(row['Dev Time']),worklogs:[],storyHours:0,subtaskHours:0,loggedHours:0,otherHours:0,subtasks:[],bugs:[],reopenCount:Number.isFinite(Number(row['Reopen Count']))?Number(row['Reopen Count']||0):0})).sort((a,b)=>a.key.localeCompare(b.key));
      // Bug links: Framework's basket 2603 sample bugs, as Bug mode shows them (only Bugs linked straight to a Story).
      const sampleBugs=team==='Framework'&&basket==='2603'?sampleBugSnapshot():emptyBugSnapshot(),reportBugs={};
      for(const story of reportStories){
        story.bugLinks=sampleBugs.edges.filter(e=>e.from===story.key&&sampleBugs.bugs[e.to]&&!sampleBugs.bugs[e.to].unavailable).map(e=>({key:e.to,link:e.relation}));
        story.bugs=[...new Set(story.bugLinks.map(b=>b.key))];
        for(const key of story.bugs){const b=sampleBugs.bugs[key];reportBugs[key]={key,summary:b.summary,status:b.status,statusCategory:b.statusCategory,relatedTeams:[team],assignee:b.assignee,priority:b.priority||'',severity:b.severity||'',reopenCount:Number(key.replace(/\D/g,''))%3};}
      }
      // Made-up sample worklogs, so both report modes have something to show: every third Story is worked on
      // by its Assignee alone, the next by its Assignee plus a colleague on a subtask, the next by nobody.
      const workers=[...new Map(reportStories.filter(s=>s.assignee).map(s=>[s.assignee.id,s.assignee])).values()];
      reportStories.forEach((story,i)=>{
        story.allBugs=[...story.bugs];story.allBugLinks=[...story.bugLinks];story.allWorklogs=[];
        const owner=story.assignee,hours=story.devTime||8;if(!owner||i%3===2)return;
        const log=(id,who,h,source)=>story.allWorklogs.push({id,author:who.name,authorId:who.id,hours:h,started:'2026-10-0'+(1+i%9)+'T09:00:00.000+0330',comment:'Sandbox sample',source,on:source===story.key?'story':'subtask'});
        log(story.key+'-1',owner,Math.round(hours*(i%3===0?0.4:0.3)),story.key);
        // Someone from another team also logs on every fourth Story; Worklog mode leaves them out.
        if(i%4===0)log(story.key+'-X',{id:'sandbox-outsider',name:'Liam Chen (other team)'},2,story.key);
        const mate=workers.find(w=>w.id!==owner.id);
        if(i%3===1&&mate){const sub=story.key+'-SUB';log(story.key+'-2',mate,Math.round(hours*0.2),sub);
          story.subtasks.push({key:sub,summary:'Sample subtask',status:'Open',assignee:mate.name,counted:false,hours:0,otherHours:Math.round(hours*0.2)});}
        story.worklogs=story.allWorklogs.filter(w=>w.authorId===owner.id).map(w=>({...w}));
        story.storyHours=story.worklogs.filter(w=>w.on==='story').reduce((a,w)=>a+w.hours,0);
        story.subtaskHours=story.worklogs.filter(w=>w.on==='subtask').reduce((a,w)=>a+w.hours,0);
        story.loggedHours=story.storyHours+story.subtaskHours;
        story.otherHours=story.allWorklogs.reduce((a,w)=>a+w.hours,0)-story.loggedHours;
      });
      const statuses=[...new Map(reportStories.map(s=>[s.status,{name:s.status,id:'',category:s.statusCategory}])).values()].filter(s=>s.name);
      return json({team,basket,basketLabel:basketLabels[basket]||basket,stories:reportStories,bugs:reportBugs,otherBugs:{},teamMembers:{source:'assignees',people:workers.map(w=>({id:w.id,name:w.name}))},statuses,excludedBugs:0,fetchedAt:new Date().toISOString().slice(0,19)+'Z',
        warnings:['Sandbox: worklogs and subtasks are made-up samples; linked bugs come from the sample bugs (Framework, basket 2603).'],
        message:`Loaded ${reportStories.length} ${reportStories.length===1?'story':'stories'} for ${teamPrefix}${team} in basket ${basket}. Jira has not been changed.`});
    }
    if(path==='/api/meeting-notes'){
      // Personal meeting notes, scoped by sandbox identity and team.
      const team=String(method==='GET'?new URL(url,location.href).searchParams.get('team')||'':body.team||'');
      if(!team)throw jiraFail('Select a team first.');
      const key=JSON.stringify([identity.username.toLowerCase(),team]);
      const list=sandboxNotes.get(key)||[];sandboxNotes.set(key,list);
      const sorted=()=>copy(list.slice().sort((a,b)=>(b.date+b.updatedAt).localeCompare(a.date+a.updatedAt)));
      if(method==='GET')return json({notes:sorted()});
      if(body.action==='delete'){const i=list.findIndex(n=>n.id===body.id);if(i<0)throw jiraFail('This note was already deleted. Reload the Meeting notes tab.');list.splice(i,1);return json({note:null,notes:sorted(),message:'Note deleted.'});}
      const raw=body.note||{};if(!/^\d{4}-\d{2}-\d{2}$/.test(String(raw.date||'')))throw jiraFail('Pick the meeting date.');
      let note=list.find(n=>n.id===raw.id);
      if(raw.id&&!note)throw jiraFail('This note is unavailable. Copy your text, then reload and create a new note.');
      if(!note){note={id:Math.random().toString(16).slice(2,14).padEnd(12,'0'),createdAt:new Date().toISOString().slice(0,19)+'Z',createdBy:identity.username};list.push(note);}
      Object.assign(note,{title:String(raw.title||''),date:raw.date,attendees:String(raw.attendees||''),notes:String(raw.notes||''),decisions:String(raw.decisions||''),questions:String(raw.questions||''),
        actions:(raw.actions||[]).filter(a=>String(a.text||'').trim()||String(a.owner||'').trim()||a.due).map(a=>({text:String(a.text||''),owner:String(a.owner||''),due:String(a.due||''),done:!!a.done})),
        updatedAt:new Date().toISOString().slice(0,19)+'Z',updatedBy:identity.username});
      return json({note:copy(note),notes:sorted(),message:'Saved.'});
    }
    if(path==='/api/sprint-meetings'){
      // Sprint meetings (sprint_meetings.py), kept in this page's memory only.
      const params=method==='GET'?new URL(url,location.href).searchParams:null;
      const team=String(params?params.get('team'):body.team||''),basket=String(params?params.get('basket'):body.basket||''),stage=String(params?params.get('stage'):body.stage||'');
      if(!team||!/^\d+$/.test(basket)||!stage.startsWith(basket+'-'))throw jiraFail('Select a team, basket and sprint first.');
      const key=`${team}|${basket}|${stage}`,list=sandboxMeetings.get(key)||[];sandboxMeetings.set(key,list);
      if(method==='GET')return json({meetings:copy(list)});
      const stamp=()=>new Date().toISOString().slice(0,19)+'Z',open=list.find(m=>!m.endedAt);
      if(body.action==='start'){
        if(open)return json({meeting:copy(open),meetings:copy(list),message:'A meeting for this sprint is already in progress.'});
        const meeting={id:Math.random().toString(16).slice(2,14),startedAt:stamp(),startedBy:'Sandbox User',endedAt:'',endedBy:'',step:'',steps:{}};
        list.unshift(meeting);return json({meeting:copy(meeting),meetings:copy(list),message:`Sprint meeting for ${stage} started.`});
      }
      if(!open||open.id!==body.id)throw jiraFail('This meeting was already ended or discarded. Reload the Sprint tab.');
      if(body.action==='cancel'){list.splice(list.indexOf(open),1);return json({meeting:null,meetings:copy(list),message:'Meeting discarded.'});}
      Object.assign(open,{steps:copy(body.steps||{}),step:String(body.step||'')});
      if(body.action==='end')Object.assign(open,{endedAt:stamp(),endedBy:'Sandbox User'});
      return json({meeting:copy(open),meetings:copy(list),message:body.action==='end'?`Sprint meeting for ${stage} ended and saved.`:'Saved.'});
    }
    if(method==='POST'&&path==='/api/jira/basket-history'){
      const rows=[...jiraIssues.keys()].map(fromJira).filter(s=>s.Team===body.team);
      const records=rows.flatMap((s,i)=>{
        const current=String(s['Basket Label']||s.Basket||'').split(' ')[0];
        const prior=current==='2604'?'2603':'2604';
        const visited=i%3===0;
        const events=[];
        const add=(date,action)=>events.push({date:date+'T09:00:00Z',action});
        if(visited&&prior===body.basket){add('2026-09-01','Entered');add('2026-09-12','Exited');}
        if(current===body.basket){
          add('2026-09-12','Entered');
          if(i%4===0){add('2026-09-18','Exited');add('2026-09-22','Entered');}
        }
        return events.length?[{...s,basketEvents:events}]:[];
      });
      return json({stories:records,warnings:[]});
    }
    if(method==='POST'&&path==='/api/jira/basket-planner'){
      // Basket Planner tab (basket_planner.py): made-up work logs of the team's Assignees in the previous basket,
      // on sample Stories, Bugs (Alpha and Beta, some Critical) and subtasks. Kept for this page like the saved copy.
      await later(500);
      const team=String(body.team||''),basket=String(body.basket||''),action=String(body.action||'load');
      const prev=basket==='2603'?'2602':String(Number(basket.slice(0,3))-(basket[3]==='1'?1:0))+(basket[3]==='1'?'4':String(Number(basket[3])-1));
      const previous={basket:prev,start:'2026-06-22',end:'2026-09-22'};
      window.__sandboxBasketPlanner=window.__sandboxBasketPlanner||{};
      const saved=window.__sandboxBasketPlanner[team+'|'+basket];
      if(action==='saved'||(action==='load'&&saved))return json({data:saved?copy(saved):null,basket,previous,message:''});
      const rows=[...jiraIssues.keys()].map(fromJira).filter(item=>item.Team===team);
      const people=[...new Map(rows.filter(r=>r.Assignee).map(r=>[r['Assignee ID']||r.Assignee,{id:r['Assignee ID']||r.Assignee,name:r.Assignee}])).values()].slice(0,8);
      const issue=(key,type,summary,extra={})=>({key,summary,type,status:'Closed',statusCategory:'done',priority:'High',severity:'',defectRelease:prev+' (ASSET-1001)',environment:'Alpha',parent:'',updated:'',...extra});
      const issues={};
      const kinds=[['Story',''],['Bug','Major'],['Bug','Critical'],['Bug','Minor'],['Task',''],['Bug','Blocker']];
      for(let n=0;n<24;n++){const [type,severity]=kinds[n%kinds.length];const key=`DEMO-${type[0]}${100+n}`;issues[key]=issue(key,type,`${type} sample ${n+1}`,{severity,environment:n%5===3?'Beta':'Alpha',defectRelease:n%7===6?'2601':prev+' (ASSET-1001)'});}
      const keys=Object.keys(issues);
      for(let n=0;n<4;n++){const key=`DEMO-SUB${n}`;issues[key]=issue(key,'Sub-task',`Subtask ${n+1}`,{parent:keys[n*6],defectRelease:'',environment:''});}
      const all=Object.keys(issues),worklogs=[];let id=1;
      people.forEach((who,w)=>{for(let n=0;n<14;n++){const key=all[(w*5+n*3)%all.length];worklogs.push({id:String(id++),issue:key,person:who.id,day:`2026-0${7+n%3}-${String(1+(n*2+w)%27).padStart(2,'0')}`,hours:[1,2,3,4,1.5,6][(n+w)%6]});}});
      const now=new Date().toISOString().slice(0,19)+'Z';
      const data={version:1,team,period:previous,people,peopleSource:'resources',fields:{defectRelease:'customfield_10113',environment:'customfield_10114',severity:'customfield_10115'},
        issues,worklogs,warnings:[],readAt:now,firstReadAt:saved?saved.firstReadAt:now,updatesOnly:action==='refresh',changedIssues:action==='refresh'?0:all.length};
      window.__sandboxBasketPlanner[team+'|'+basket]=data;
      return json({data:copy(data),basket,previous,message:`${worklogs.length} work logs of ${teamPrefix}${team} in basket ${prev} (${action==='refresh'?'0 changed issues read':'read from Jira'}). Jira has not been changed.`});
    }
    if(method==='POST'&&path==='/api/jira/pi-plan'){
      // PI Plan (pi_plan.load): the team's Candidate = Yes stories without a Basket, expanded to include all
      // sibling Stories under those Changes (including other-team and already-basketed read-only siblings) plus
      // linked dependencies and any manually-added Changes.
      await later(300);
      const {team,basket}=piPlanRequest(body);
      const allRows=[...PI_PLAN_ROWS,...PI_PLAN_MANUAL_ROWS];
      const moved=allRows.filter(row=>row.Team===team&&piPlan.moved[row['Issue Key']]===basket)
        .map(row=>({...copy(row),Basket:basket,'Basket Label':piPlanLabel(basket),'Dev Stage':String(row['Dev Stage']||'').startsWith(basket+'-')?row['Dev Stage']:''}));
      const stories=piPlanCandidates(team,basket);
      const seenKeys=new Set(stories.map(row=>row['Issue Key']));
      const manualLoaded=[];
      if(Array.isArray(body.manualChanges)){
        for(const raw of body.manualChanges){
          const changeKey=String(raw||'').trim().toUpperCase();
          if(!STORY_KEY.test(changeKey)||!(changeKey in piPlanChanges))continue;
          const pack=piPlanManualForChange(changeKey,team,basket);
          let added=0;
          for(const row of pack.stories){
            if(!seenKeys.has(row['Issue Key'])){seenKeys.add(row['Issue Key']);stories.push(row);added++;}
          }
          manualLoaded.push({...pack.change,added,skipped:pack.skipped});
        }
      }
      const dependencies=PI_PLAN_DEP_ROWS.map(row=>{
        const movedBasket=piPlan.moved[row['Issue Key']]||'';
        const effectiveBasket=row.Basket||movedBasket;
        const stage=String(row['Dev Stage']||'');
        return {...copy(row),
          Basket:effectiveBasket,'Basket Label':effectiveBasket?piPlanLabel(effectiveBasket):'',
          'Other Team':row.Team!==team,
          'Old Dev Stage':!effectiveBasket&&stage&&!stage.startsWith(basket+'-')?stage:''};
      });
      const filled=basket===secondaryBasket?PI_PLAN_FILLED.filter(row=>row.Team===team).map(copy)
        :stories.filter(row=>String(row.Basket||'')===basket&&(row.Team===team||(row.Teams||[]).includes(team))).map(copy);
      const tsrHours=basket===secondaryBasket?260:240,bugHours=basket===secondaryBasket?74:68,bufferHours=basket===secondaryBasket?37:34;
      const totalHours=tsrHours+bugHours+bufferHours;
      const snap=sample.resources[basket]?.teams?.[team]||sample.resources['2603']?.teams?.[team]||sample.resources['2604']?.teams?.[team];
      const members=snap?snap.people.length:5,totalPlannable=snap?Math.round(snap.totalPlannable*100)/100:3.9;
      return json({team,basket,basketLabel:piPlanLabel(basket),stories,dependencies,filled:[...filled,...moved],
        tsrCapacity:{hours:tsrHours,teamIssue:'TEAM-'+basket,warning:''},
        teamCapacity:{teamIssue:'TEAM-'+basket,tsr:tsrHours,bug:bugHours,basketBug:bugHours,bugOnly:0,buffer:bufferHours,total:totalHours,members,totalPlannable,warning:''},
        manualChanges:manualLoaded,warnings:[]});
    }
    if(method==='POST'&&path==='/api/jira/pi-plan/change'){
      // pi_plan.load_change: look up one Change and return all its child Stories (own-team, other-team, basketed read-only).
      await later(250);
      const {team,basket}=piPlanRequest(body);
      const key=String(body.key||'').trim().toUpperCase();
      if(!STORY_KEY.test(key))throw jiraFail('Enter a Change key, such as CHG-12345.','PI_PLAN_BAD_KEY');
      if(!(key in piPlanChanges))throw jiraFail(`${key} doesn’t exist in Jira, or you can’t see it.`,'MOVER_NOT_FOUND');
      const pack=piPlanManualForChange(key,team,basket);
      return json({team,basket,change:pack.change,stories:pack.stories,dependencies:[],skipped:pack.skipped,warnings:[]});
    }
    if(method==='POST'&&path==='/api/jira/pi-plan/apply'){
      // pi_plan.apply: each key in order; basketed rows are always skipped; non-candidate needs manualKeys;
      // other-team needs otherTeamKeys. PIP-402 is reported unconfirmed once to exercise Check save status.
      await later(600);
      const {team,basket}=piPlanRequest(body);
      const keys=Array.isArray(body.keys)?body.keys.map(k=>String(k).trim().toUpperCase()):[];
      if(!keys.length||keys.length>100||!keys.every(k=>STORY_KEY.test(k)))throw jiraFail('Send 1 to 100 Story keys.');
      const keySet=new Set(keys);
      const manualKeys=new Set(Array.isArray(body.manualKeys)?body.manualKeys.map(k=>String(k).trim().toUpperCase()):[]);
      for(const mk of manualKeys){if(!STORY_KEY.test(mk)||!keySet.has(mk))throw jiraFail('Invalid manual issue keys.','APPLY_INVALID');}
      const otherTeamKeys=new Set(Array.isArray(body.otherTeamKeys)?body.otherTeamKeys.map(k=>String(k).trim().toUpperCase()):[]);
      for(const ok of otherTeamKeys){if(!STORY_KEY.test(ok)||!keySet.has(ok))throw jiraFail('Invalid manual issue keys.','APPLY_INVALID');}
      const allByKey=new Map([...PI_PLAN_ROWS,...PI_PLAN_MANUAL_ROWS,...PI_PLAN_DEP_ROWS].map(row=>[row['Issue Key'],row]));
      const results=keys.map(key=>{
        if(piPlan.moved[key])return {key,outcome:'skipped',reason:'already in basket '+piPlan.moved[key],clearedStage:''};
        const row=allByKey.get(key);
        if(!row)return {key,outcome:'skipped',reason:'no longer a candidate',clearedStage:''};
        if(row.Basket)return {key,outcome:'skipped',reason:'already in basket '+row.Basket,clearedStage:''};
        if(row.Candidate!=='Yes'&&!manualKeys.has(key))return {key,outcome:'skipped',reason:'no longer a candidate',clearedStage:''};
        if(row.Team!==team&&!otherTeamKeys.has(key))return {key,outcome:'skipped',reason:'team removed',clearedStage:''};
        piPlan.moved[key]=basket;
        const stage=String(row['Dev Stage']||'');
        const cleared=stage&&!stage.startsWith(basket+'-')?stage:'';
        if(key==='PIP-402'&&!piPlan.unconfirmed.includes(key)){piPlan.unconfirmed.push(key);
          return {key,outcome:'unconfirmed',reason:"Jira hasn't confirmed this save. Check the story in Jira; PI Planner won't send it again.",clearedStage:''};}
        return {key,outcome:'moved',reason:'',clearedStage:cleared};
      });
      return json({basket,results});
    }
    if(method==='POST'&&path==='/api/jira/pi-plan/status'){
      // pi_plan.check_status: this account's own PI Plan save of one Story, read back from "Jira". Not a story route,
      // so a PI Plan Story needn't be planned here. PIP-402's unconfirmed save did land.
      const key=typeof body.key==='string'&&STORY_KEY.test(body.key)?body.key.toUpperCase():'';
      if(!key)throw jiraFail('Invalid issue key.','APPLY_INVALID');
      if(!piPlan.unconfirmed.includes(key))throw jiraFail(`No PI Plan save to check for ${key}.`,'PI_PLAN_NO_SAVE');
      return json({message:'Confirmed saved in Jira.'});
    }
    if(method==='POST'&&path==='/api/jira/sprint'){
      // Sprint tab (sprint_view.py) from the sample Stories: made-up work logs by the team's Assignees on the
      // sprint's working days up to today, with a few days left empty so the Work log tab has something to flag.
      await later(400);
      const team=String(body.team||''),basket=String(body.basket||''),stage=String(body.stage||'');
      const calendar=basket==='2603'?sandboxSchedule()||[]:[];
      let row=calendar.find(s=>s.stage===stage),baskets=null;
      if(body.period==='baskets'&&calendar.length){
        // "Last 3 baskets": the sandbox puts each earlier basket three months before the next (sprint_view.basket_period).
        const iso=d=>d.toISOString().slice(0,10),now=new Date(),todayIso=`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
        const starts=[new Date(calendar[0].gregorianStart+'T00:00:00Z')];
        for(let n=1;n<4;n++){const d=new Date(starts[0]);d.setUTCMonth(d.getUTCMonth()-3);starts.unshift(d);}
        baskets=['2504','2601','2602','2603'].map((b,n)=>{const end=n<3?new Date(starts[n+1]):null;if(end)end.setUTCDate(end.getUTCDate()-1);return {basket:b,start:iso(starts[n]),end:end?iso(end):todayIso};});
        row={stage:`${baskets[0].basket} to ${baskets[3].basket}`,gregorianStart:baskets[0].start,gregorianEnd:baskets[3].end,gregorianSprintDay:'',workingDays:null};
      }
      if(!row)throw jiraFail(`Basket ${basket} has no dates for sprint ${stage}, so its work logs cannot be read.`,'NO_SPRINT_DATES');
      const rows=[...jiraIssues.keys()].map(fromJira).filter(item=>item.Team===team&&String(item.Basket||'')===basket);
      const people=[...new Map(rows.filter(r=>r.Assignee).map(r=>[r['Assignee ID']||r.Assignee,{id:r['Assignee ID']||r.Assignee,name:r.Assignee}])).values()];
      const days=[];for(let d=new Date(row.gregorianStart+'T00:00:00Z');d.toISOString().slice(0,10)<=row.gregorianEnd;d.setUTCDate(d.getUTCDate()+1)){const wd=d.getUTCDay();days.push({day:d.toISOString().slice(0,10),weekday:['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][wd],working:wd!==4&&wd!==5});}
      const now=new Date(),today=`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
      const issues={};
      for(const r of rows)issues[r['Issue Key']]={key:r['Issue Key'],summary:r.Summary||'',type:'Story',status:r.Status||'',statusCategory:'',parent:'',parentType:''};
      const keys=Object.keys(issues);
      const extra=[['DEMO-B1','Bug','Login fails after password reset'],['DEMO-B2','Bug','Report totals off by one'],['DEMO-T1','Task','Prepare release notes'],['DEMO-S1','Sub-task','Review code',keys[0]],['DEMO-S2','Sub-task','Unit tests',keys[1]]];
      for(const [key,type,summary,parent] of extra)issues[key]={key,summary,type,status:'In Progress',statusCategory:'indeterminate',parent:parent||'',parentType:parent?'Story':''};
      const all=Object.keys(issues),worklogs=[];
      people.forEach((who,w)=>days.forEach((d,i)=>{
        if(!d.working||d.day>today||(w*3+i)%7===5)return;
        const a=all[(w*5+i)%all.length],b=all[(w*2+i*3+1)%all.length];
        worklogs.push({id:`${who.id}-${d.day}-1`,issue:a,person:who.id,day:d.day,hours:2+(w+i)%4,comment:'Sandbox sample'});
        if((w+i)%3===0)worklogs.push({id:`${who.id}-${d.day}-2`,issue:b,person:who.id,day:d.day,hours:2,comment:'Sandbox sample'});
      }));
      const used=new Set(worklogs.map(l=>l.issue));
      return json({team,basket,sprint:{stage:row.stage,start:row.gregorianStart,end:row.gregorianEnd,sprintDay:row.gregorianSprintDay,workingDays:row.workingDays,...(baskets?{baskets}:{})},days,people,peopleSource:'resources',
        issues:Object.fromEntries(Object.entries(issues).filter(([k])=>used.has(k))),worklogs,fetchedAt:new Date().toISOString().slice(0,19)+'Z',
        warnings:['Sandbox: the work logs are made-up samples.'],message:`Loaded ${worklogs.length} work logs for ${teamPrefix}${team} in sprint ${stage}. Jira has not been changed.`});
    }
    // Ask AI is the one part the server answers (ai_assistant.handle_sandbox): only the sandbox's fictional page
    // details go to it, and it refuses unless the server's AI provider is marked for the sandbox.
    if(['GET /api/ai/status','POST /api/ai/chat'].includes(method+' '+path))
      return liveFetch('/api/sandbox'+path.slice(4),{...options,method});
    if(method==='POST'&&path.startsWith('/api/jira/mover/'))return sandboxMover(path,body);
    // Sandbox modules loaded after this file (demo-files.js, demo-access.js) answer their own routes.
    for(const handle of modules){const reply=await handle({method,url,path,body,options});if(reply)return reply;}
    const batchResponse=await sandboxBatch(url,method,body);
    if(batchResponse)return batchResponse;
    // A real route the sandbox does not simulate. Nothing is sent to the server.
    throw new Refusal('This part of PI Planner isn’t available in the sandbox. Nothing was sent to Jira or the server.',method==='GET'?404:403,'SANDBOX_UNAVAILABLE');
  }
  const scenarios=[
    ['overview','Overview','Framework','2603','all',''],['blocked','Blocked chains','Framework','2603','blockingPredecessors',''],
    ['conflicts','Stage conflicts','Framework','2603','stageConflict',''],['capacity','Capacity pressure','Payments','2603','all',''],
    ['missing','Missing estimates','Framework','2603','all','Unestimated'],['future','Future basket','MobileApp','2604','all','']];
  function chooseScenario(button){
    const config=scenarios.find(item=>item[0]===button.dataset.demoScenario);if(!config)return;
    const [,label,nextTeam,nextBasket,indicator,search]=config,teamSelect=document.querySelector('#team'),basketSelect=document.querySelector('#basket');
    teamSelect.value=nextTeam;teamSelect.dispatchEvent(new Event('change',{bubbles:true}));
    basketSelect.value=nextBasket;basketSelect.dispatchEvent(new Event('change',{bubbles:true}));
    // The status filter is a custom listbox now; set its state and let the search input's render apply it.
    if(typeof storyIndicatorFilter!=='undefined')storyIndicatorFilter=indicator;
    const searchInput=document.querySelector('#search');searchInput.value=search;searchInput.dispatchEvent(new Event('input',{bubbles:true}));
    document.querySelectorAll('[data-demo-scenario]').forEach(item=>item.classList.toggle('active',item===button));
    const current=document.querySelector('#demo-scenario-current');if(current)current.textContent=label;
  }
  // The sandbox chip: who is signed in, with a switch to a sample teammate to try their access, Reset sandbox and the
  // real sign-in.
  function sandboxChip(){
    const el=(tag,props={},...children)=>{const node=Object.assign(document.createElement(tag),props);node.append(...children);return node;};
    const chip=el('details',{id:'sandbox-chip',className:'sandbox-chip'});
    const summary=el('summary',{title:'Sandbox mode: fictional data. Nothing reaches Jira or the server.'},'Sandbox · '+identity.displayName);
    const choose=el('select',{id:'sandbox-person'});
    for(const [username,name] of [[OWNER.username,OWNER.displayName],...Object.values(people)]){
      const access=window.PIPlannerDemo.describeAccess?.(username);
      choose.append(el('option',{value:username,selected:username===identity.username},access?`${name} · ${access}`:name));
    }
    choose.onchange=()=>signInAs(choose.value);
    const applied=allAccess()?.applied;
    const reset=el('button',{type:'button',className:'sandbox-reset'},'Reset sandbox');
    reset.onclick=()=>{const text='Every sandbox change in this browser is removed.';if(window.PIPlannerDialog)window.PIPlannerDialog.ask({title:'Start the sandbox again from the sample data?',body:text,confirmLabel:'Reset sandbox',tone:'danger'}).then(ok=>{if(ok)resetSandbox();});else if(confirm('Start the sandbox again from the sample data? '+text))resetSandbox();};
    const signIn=el('a',{href:'login.html'},'Sign in with Jira');signIn.dataset.pageTransition='';
    chip.append(summary,el('div',{className:'sandbox-menu'},
      el('label',{},'Signed in as',choose),
      el('p',{},applied?'Access rules are applied, so each person has only what their roles give them.'
        :'Access rules aren’t applied yet, so everyone can use every feature except Access and Publish (Apply to Jira, batches, moves), which need a role that grants them. Apply the rules in Access to try each person’s limits.'),
      el('p',{},'Your sandbox changes are kept for every sandbox page and tab in this browser until you reset.'),
      el('div',{className:'sandbox-menu-actions'},reset,signIn)));
    document.addEventListener('click',event=>{if(chip.open&&!chip.contains(event.target))chip.open=false;});
    chip.addEventListener('keydown',event=>{if(event.key==='Escape'&&chip.open){chip.open=false;summary.focus();}});
    return chip;
  }
  let refreshPreviewShown=false;
  function enhance(){
    document.body.classList.add('sample-dashboard');let banner=document.getElementById('demo-banner');
    if(!banner){banner=document.createElement('div');banner.id='demo-banner';banner.className='demo-banner demo-workbench';
      banner.innerHTML=`<div class="demo-banner-copy"><strong>Sandbox mode</strong><span>Full fictional workspace · changes are kept in this browser until you reset the sandbox</span></div>
        <div class="demo-scenarios" aria-label="Demo situations">${scenarios.map(([id,label],i)=>`<button type="button" data-demo-scenario="${id}" class="${i===0?'active':''}">${label}</button>`).join('')}</div>
        <span id="demo-scenario-current" class="demo-current">Overview</span><a href="login.html" data-page-transition>Sign in with Jira →</a>`;
      document.querySelector('main').prepend(banner);banner.querySelectorAll('[data-demo-scenario]').forEach(button=>button.onclick=()=>chooseScenario(button));}
    // Every screen and button of the real planner shows; the header chip says this is the sandbox and who is signed in.
    const header=document.querySelector('.workspace > header');
    if(header&&!header.querySelector('#sandbox-chip')){
      const chip=sandboxChip(),sprint=header.querySelector('#current-sprint-chip');
      if(sprint)sprint.before(chip);else header.append(chip);
    }
    const refreshButton=document.querySelector('#jira-refresh');
    if(refreshButton&&mode.get('refreshPreview')==='1'&&!refreshPreviewShown){refreshPreviewShown=true;setTimeout(()=>refreshButton.click(),0);}
    // Issue links keep their Jira address so right-click (Open story page, Preview) works; a click is stopped below.
    document.querySelectorAll('.issue-link').forEach(el=>{
      const k=el.dataset.issueKey||(/\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)/.exec(el.getAttribute('href')||'')||[])[1]||el.textContent.trim();
      el.title=k?`${k} · Fictional sample issue (right-click to open its story page)`:'Fictional sample issue: right-click to open its story page';
    });
    window.PIPlannerReleaseAgent?.sync?.();
  }
  // bugs: the sample bug snapshot, read by the release agent (release-agent.js).
  // use(handler): a sandbox module answers requests the core does not; handler({method,url,path,body,options})
  // returns a Response, or null to pass.
  // keep(name,{save,load}): a module's part of the saved sandbox. reset() starts again from the sample. signInAs(username)
  // switches to the owner or a sample teammate. identity is who is signed in now, owner the sandbox's owner.
  // ---- PI Plan (pi_plan.py): fictional candidates of two teams in four Changes (ranks 1, 2, 0 and none), three
  // customers (one Change has two), one story with an old Dev Stage, one with a Basket already (never listed), and
  // five Framework stories already in basket 2604. Apply moves keys out of the candidates in this sandbox only.
  const piPlanChanges={'PIP-100':[1,'درگاه سفارش آنلاین','مشتری نمونه'],'PIP-200':[2,'یکپارچه‌سازی بیمه','مشتری نمونه; بیمه نمونه'],
    'PIP-300':[0,'گزارش‌های فروشگاه','فروشگاه نمونه'],'PIP-400':['','بهبودهای داخلی',''],'PIP-500':[3,'پرداخت قسطی','بیمه نمونه'],
    'PIP-700':[4,'احراز هویت دو مرحله‌ای','مشتری نمونه'],'PIP-800':[5,'آرشیو اسناد قدیمی','بیمه نمونه'],
    'PIP-900':[6,'زیرساخت مشترک پرداخت','مشتری نمونه']};
  const piPlanRow=(key,summary,change,effort,skill,person,options={})=>{
    const [rank,changeSummary,customer]=piPlanChanges[change];
    return {...story(key,summary,'Orders',effort??0,0,options.status||'Open',skill,person,options.predecessor||'',options.successor||'',{change,rank,changeSummary,team:options.team||'Framework',relatedTeams:options.relatedTeams}),
      Basket:options.basket||'','Basket Label':options.basket?piPlanLabel(options.basket):'','Dev Stage':options.stage||'','Analysis Stage':'','Test Stage':'','Sprint IDs':[],
      ...(effort==null?{'Dev Time':'','Analysis Time':'','Test Time':''}:{}),Candidate:options.candidate??'Yes','Change Customer':customer};
  };
  const PI_PLAN_ROWS=[
    piPlanRow('PIP-101','ثبت درخواست سفارش آنلاین','PIP-100',40,'java','alex',{successor:'PIP-102',relatedTeams:[`${teamPrefix}A-Platform`,`${teamPrefix}Framework`,`${teamPrefix}PlatformTest`]}),
    piPlanRow('PIP-102','بررسی خودکار مدارک سفارش','PIP-100',24,'java','jordan',{predecessor:'PIP-101',relatedTeams:[`${teamPrefix}A-Platform`,`${teamPrefix}Framework`,`${teamPrefix}PlatformTest`]}),
    piPlanRow('PIP-103','صفحه پیگیری درخواست','PIP-100',16,'dotnet','sam',{relatedTeams:[`${teamPrefix}A-Platform`,`${teamPrefix}Framework`,`${teamPrefix}PlatformTest`]}),
    piPlanRow('PIP-109','اعلان نتیجه درخواست','PIP-100',12,'java','maya',{basket:'2603',relatedTeams:[`${teamPrefix}A-Platform`,`${teamPrefix}Framework`,`${teamPrefix}PlatformTest`]}),
    piPlanRow('PIP-201','دریافت استعلام بیمه','PIP-200',32,'java','alex',{stage:'2603-03',predecessor:'PIP-901',relatedTeams:[`${teamPrefix}A-Platform`,`${teamPrefix}Framework`,`${teamPrefix}WebPortal`,`${teamPrefix}PlatformTest`]}),
    {...piPlanRow('PIP-202','نمایش پوشش بیمه در پرونده','PIP-200',null,'dotnet','nina',{relatedTeams:[`${teamPrefix}A-Platform`,`${teamPrefix}Framework`,`${teamPrefix}WebPortal`,`${teamPrefix}PlatformTest`]}), 'Finish Together':'PIP-901'},
    piPlanRow('PIP-301','گزارش فروش روزانه','PIP-300',20,'java','jordan',{predecessor:'PIP-902'}),
    piPlanRow('PIP-302','خروجی اکسل گزارش‌ها','PIP-300',12,'java','maya'),
    piPlanRow('PIP-401','پاک‌سازی لاگ‌های قدیمی','PIP-400',8,'java','sam'),
    piPlanRow('PIP-402','به‌روزرسانی کتابخانه‌ها','PIP-400',10,'dotnet','nina'),
    piPlanRow('PIP-601','محاسبه کارمزد سفارش','PIP-100',30,'java','liam',{team:'Payments',relatedTeams:[`${teamPrefix}A-Payments`,`${teamPrefix}Payments`,`${teamPrefix}PaymentsTest`]}),
    piPlanRow('PIP-602','تسویه حق بیمه','PIP-200',18,'java','liam',{team:'Payments',relatedTeams:[`${teamPrefix}A-Payments`,`${teamPrefix}Payments`,`${teamPrefix}PaymentsTest`]}),
    piPlanRow('PIP-604','Payment audit trail','PIP-400',8,'java','liam',{team:'Payments',candidate:'No'}),
    piPlanRow('PIP-603','تطبیق فروش فروشگاه','PIP-300',22,'dotnet','nina',{team:'Payments',relatedTeams:[`${teamPrefix}A-Payments`,`${teamPrefix}Payments`,`${teamPrefix}PaymentsTest`]})];
  const PI_PLAN_DEP_ROWS=[
    piPlanRow('PIP-901','سرویس اعتبارسنجی مشترک','PIP-900',14,'java','liam',{team:'Payments',candidate:'No',successor:'PIP-201'}),
    piPlanRow('PIP-902','گزارش تسویه پایه','PIP-900',12,'java','liam',{team:'Payments',basket:'2603',successor:'PIP-301'})];
  const PI_PLAN_MANUAL_ROWS=[
    piPlanRow('PIP-701','تایید پیامکی ورود','PIP-700',28,'java','alex',{candidate:'No',relatedTeams:[`${teamPrefix}A-Platform`,`${teamPrefix}Framework`,`${teamPrefix}PlatformTest`]}),
    piPlanRow('PIP-702','مدیریت توکن دو مرحله‌ای','PIP-700',16,'java','jordan',{candidate:'No',stage:'2603-04'}),
    piPlanRow('PIP-703','گزارش تلاش‌های ناموفق','PIP-700',12,'java','sam',{candidate:'No',basket:'2603'}),
    piPlanRow('PIP-704','تنظیمات پرداخت امن','PIP-700',10,'java','liam',{candidate:'No',team:'Payments'}),
    piPlanRow('PIP-801','انتقال پرونده‌های قدیمی','PIP-800',14,'java','maya',{candidate:'No',basket:'2603'})];
  const PI_PLAN_FILLED=[['PIP-501','پرداخت قسطی',60],['PIP-502','جدول اقساط',48],['PIP-503','یادآور سررسید قسط',36],
    ['PIP-504','گزارش اقساط معوق',24],['PIP-505','تنظیمات طرح اقساط',16]].map(([key,summary,effort],i)=>
    piPlanRow(key,summary,'PIP-500',effort,i===3?'dotnet':'java','alex',{basket:secondaryBasket,status:i===0?'In Progress':'Open'}));
  function piPlanLabel(basket){return basketLabels[basket]||`${basket} (ASSET-${1000+Number(basket)%1000})`;}
  function piPlanRequest(body){
    const team=String(body.team||''),basket=String(body.basket||secondaryBasket).trim();
    if(!sample.teams.includes(team))throw jiraFail('Select a team for PI Plan.');
    if(!/^[0-9]{3}[1-4]$/.test(basket))throw jiraFail(`Choose a target basket such as ${secondaryBasket} (four digits ending in 1 to 4).`);
    return {team,basket};
  }
  function piPlanNormalizeSibling(row,team,basket,manual=false){
    const movedBasket=piPlan.moved[row['Issue Key']]||'';
    const effectiveBasket=row.Basket||movedBasket;
    const stage=String(row['Dev Stage']||'');
    return {...copy(row),
      Basket:effectiveBasket,'Basket Label':effectiveBasket?piPlanLabel(effectiveBasket):'',
      'Other Team':row.Team!==team,
      'Old Dev Stage':!effectiveBasket&&stage&&!stage.startsWith(basket+'-')?stage:'',
      'Not Candidate':!effectiveBasket&&row.Candidate!=='Yes',
      ...(manual?{'Manual Added':true}:{'Change Sibling':true})};
  }
  function piPlanCandidates(team,basket){
    const seeds=PI_PLAN_ROWS.filter(row=>row.Candidate==='Yes'&&row.Team===team&&
      !row.Basket&&!piPlan.moved[row['Issue Key']]&&!isCancelledStory(row));
    const seedChanges=new Set(seeds.map(row=>row.Change).filter(Boolean));
    const seedKeys=new Set(seeds.map(row=>row['Issue Key']));
    const out=seeds.map(row=>{
      const stage=String(row['Dev Stage']||'');
      return {...copy(row),'Old Dev Stage':stage&&!stage.startsWith(basket+'-')?stage:''};
    });
    for(const row of PI_PLAN_ROWS){
      if(seedKeys.has(row['Issue Key'])||!seedChanges.has(row.Change))continue;
      out.push(piPlanNormalizeSibling(row,team,basket,false));
    }
    return out;
  }
  function piPlanManualForChange(changeKey,team,basket){
    const [,summary]=piPlanChanges[changeKey];
    const skipped={alreadyBasketed:0,otherTeam:0,nonStory:0,unreadable:0};
    const out=[];
    for(const row of [...PI_PLAN_ROWS,...PI_PLAN_MANUAL_ROWS,...PI_PLAN_DEP_ROWS]){
      if(row.Change!==changeKey)continue;
      const item=piPlanNormalizeSibling(row,team,basket,true);
      if(item['Other Team'])skipped.otherTeam++;
      if(item.Basket)skipped.alreadyBasketed++;
      out.push(item);
    }
    return {change:{key:changeKey,summary,status:'Open',type:'Change'},stories:out,skipped};
  }
  let piPlan={moved:{},unconfirmed:[]};
  let calcOverrides={};const calcReviews=new Map();
  keep('calculator',{save:()=>copy(calcOverrides),load:saved=>{calcOverrides=copy(saved||{});}});
  keep('pi-plan',{save:()=>copy(piPlan),load:saved=>{piPlan={moved:{...(saved?.moved||{})},unconfirmed:[...(saved?.unconfirmed||[])]};}});
  keep('cto-drafts',{save:()=>[...approvalDrafts],load:rows=>{approvalDrafts.clear();for(const [key,value] of rows||[])approvalDrafts.set(key,value);}});
  window.PIPlannerDemo={enhance,sample,bugs:sampleBugSnapshot,reset:resetSandbox,keep,signInAs,
    use:handler=>{modules.push(handler);},json,people,owner:{...OWNER},get identity(){return {...identity};}};
  window.PIPlannerSandbox=window.PIPlannerDemo;

  // Links between the planner and story pages keep the sandbox on; sample keys never open the real Jira.
  const flag=mode.get('demo')==='1'?'demo':'sandbox';
  const keepSandbox=href=>{try{const u=new URL(href,location.href);
    if(u.origin!==location.origin||!/^\/(story\/|planner\.html$|choose-team\.html$|polls\.html$|excel(?:\.html)?$|community(\/|$)|combiner(\/|$))/.test(u.pathname)||u.searchParams.get(flag)==='1')return href;
    u.searchParams.set(flag,'1');return u.pathname+u.search+u.hash;}catch{return href;}};
  const isJira=href=>String(href||'').startsWith(jiraBase+'/');
  if(typeof document!=='undefined'){
    // Page moves made in code (Choose your team → planner) stay in the sandbox too.
    const keepGoing=navigation=>navigation&&{...navigation,go:href=>navigation.go(keepSandbox(String(href)))};
    let navigation=keepGoing(window.PIPlannerNavigation);
    Object.defineProperty(window,'PIPlannerNavigation',{configurable:true,get:()=>navigation,set:value=>{navigation=keepGoing(value);}});
    const liveOpen=window.open.bind(window);
    window.open=(href,...rest)=>isJira(String(href))?(notice('Sample issue: it exists only in this sandbox, not in Jira.'),null):liveOpen(keepSandbox(String(href)),...rest);
    let note,timer;
    function notice(text){
      if(window.StoryPage?.toast)return window.StoryPage.toast(text);
      if(!note){note=document.createElement('div');note.className='jira-preview-toast';note.setAttribute('role','status');document.body.append(note);}
      clearTimeout(timer);note.textContent=text;timer=setTimeout(()=>{note.textContent='';},3000);
    }
    const apiDownload=anchor=>{try{const u=new URL(anchor.href,location.href);return u.origin===location.origin&&u.pathname.startsWith('/api/')?u:null;}catch{return null;}};
    const follow=event=>{
      const anchor=event.composedPath().find(node=>node?.tagName==='A'&&node.hasAttribute('href'));if(!anchor||anchor.hasAttribute('data-sandbox-exit'))return;
      const download=apiDownload(anchor);
      if(download){event.preventDefault();if(event.type==='click'||event.button===1)save(anchor,download);return;}
      if(isJira(anchor.href)){event.preventDefault();if(event.type==='click'||event.button===1)notice('Sample issue: right-click it and choose Open story page.');return;}
      const kept=keepSandbox(anchor.getAttribute('href'));if(kept!==anchor.getAttribute('href'))anchor.setAttribute('href',kept);
    };
    document.addEventListener('click',follow,true);document.addEventListener('auxclick',follow,true);
    // Links get the flag as soon as they appear, so the browser's own Open in new tab and Copy link keep it as well.
    const PAGE_LINK=/(^|\/)(story\/|planner\.html|choose-team\.html|excel(?:\.html)?(?:$|[?#]))/;
    const flagLink=anchor=>{if(anchor.hasAttribute('data-sandbox-exit'))return;const href=anchor.getAttribute('href');if(!href||!PAGE_LINK.test(href))return;const kept=keepSandbox(href);if(kept!==href)anchor.setAttribute('href',kept);};
    new MutationObserver(records=>{for(const record of records){
      if(record.type==='attributes'){if(record.target.tagName==='A')flagLink(record.target);continue;}
      for(const node of record.addedNodes)if(node.nodeType===1){if(node.tagName==='A')flagLink(node);node.querySelectorAll('a[href]').forEach(flagLink);}
    }}).observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:['href']});
    document.querySelectorAll('a[href]').forEach(flagLink);  // links parsed before this script ran
    // The story page's "Open another issue" form opens the next issue in the sandbox too.
    document.addEventListener('submit',event=>{
      const form=event.target;if(form?.id!=='sv-key-form')return;
      const key=String(form.elements.key?.value||'').trim().toUpperCase();
      if(!/^[A-Z][A-Z0-9_]*-\d+$/.test(key))return;  // the page shows its own error
      event.preventDefault();event.stopImmediatePropagation();location.assign(keepSandbox('/story/'+encodeURIComponent(key)));
    },true);
    // Downloads from the API (Excel export, the batch template, the access rules) are made in this tab as well and
    // saved from memory, so a download link never reaches the server either.
    const liveClick=HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click=function(){const target=apiDownload(this);return target?void save(this,target):liveClick.call(this);};
    async function save(anchor,target){
      const response=await window.fetch(target.pathname+target.search);
      if(!response.ok){let text='';try{text=(await response.json()).error;}catch{}notice(text||'This download isn’t available in the sandbox.');return;}
      const disposition=/filename="?([^";]+)"?/i.exec(response.headers.get('Content-Disposition')||'');
      const link=document.createElement('a'),href=URL.createObjectURL(await response.blob());
      link.href=href;link.download=disposition?.[1]||anchor.getAttribute('download')||target.pathname.split('/').pop();
      liveClick.call(link);setTimeout(()=>URL.revokeObjectURL(href),60000);
    }
    // Choose your team: the same steps as after signing in, read from the fictional Jira.
    if(location.pathname==='/choose-team.html')document.addEventListener('DOMContentLoaded',()=>{
      const brand=document.querySelector('.entry-team-card > .entry-brand');
      if(brand){const chip=document.createElement('span');chip.className='sv-sandbox-chip';chip.textContent='Sandbox · '+identity.displayName;brand.after(chip);}
    });
    // The story page has no planner header: mark it as the sandbox.
    if(location.pathname.startsWith('/story/'))document.addEventListener('DOMContentLoaded',()=>{
      document.body.classList.add('sample-dashboard');
      const bar=document.querySelector('.sv-appbar-gap');
      if(bar){const chip=document.createElement('span');chip.className='sv-sandbox-chip';chip.textContent='Sandbox · '+identity.displayName;bar.before(chip);}
    });
  }
})();
