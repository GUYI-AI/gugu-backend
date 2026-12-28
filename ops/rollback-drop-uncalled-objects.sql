-- Put back what 20261226185000_drop_uncalled_objects dropped. Stops unless it is the latest release.
-- A layer that added its own policies or grants to these tables has to add them again.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SET LOCAL check_function_bodies = off;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1', 0));
DO $order$
BEGIN
    IF (SELECT max(version) FROM gugu_install.releases WHERE version <> 'foundation-v1')
        IS DISTINCT FROM '20261226185000_drop_uncalled_objects' THEN
        RAISE EXCEPTION 'Dropped object rollback requires its release and no later release';
    END IF;
END $order$;

-- The foreign keys and indexes below block writers of these. Take them together, before the first change.
LOCK TABLE identity.users, identity.gugu_devices, chat.chats, chat.workspace_items, chat.message_deliveries, chat.account_revisions IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE chat.catch_up_summaries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_user_id text NOT NULL,
    scope_chat_id text,
    status text DEFAULT 'pending'::text NOT NULL,
    window_since timestamp with time zone,
    total_count integer DEFAULT 0 NOT NULL,
    agents_active jsonb DEFAULT '[]'::jsonb NOT NULL,
    overview jsonb DEFAULT '[]'::jsonb NOT NULL,
    outputs jsonb DEFAULT '[]'::jsonb NOT NULL,
    mentions jsonb DEFAULT '[]'::jsonb NOT NULL,
    pending jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT catch_up_summaries_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'generating'::text, 'ready'::text, 'failed'::text])))
);

ALTER TABLE chat.catch_up_summaries OWNER TO postgres;

CREATE TABLE chat.file_device_revisions_retired (
    item_id uuid NOT NULL,
    version integer NOT NULL,
    host_device_id text,
    host_project_id text NOT NULL,
    relative_path text NOT NULL,
    sha256 text NOT NULL,
    size_bytes bigint NOT NULL,
    file_name text NOT NULL,
    content_type text NOT NULL,
    CONSTRAINT file_device_revisions_content_type_check CHECK ((content_type <> ''::text)),
    CONSTRAINT file_device_revisions_file_name_check CHECK ((file_name <> ''::text)),
    CONSTRAINT file_device_revisions_relative_path_check CHECK (((length(relative_path) >= 1) AND (length(relative_path) <= 4096) AND (relative_path !~ '(^/|//|/$|:|\\|[[:cntrl:]]|(^|/)\.\.?(/|$))'::text))),
    CONSTRAINT file_device_revisions_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT file_device_revisions_size_bytes_check CHECK ((size_bytes >= 0)),
    CONSTRAINT file_device_revisions_version_check CHECK ((version > 0))
);

ALTER TABLE chat.file_device_revisions_retired OWNER TO postgres;

CREATE TABLE chat.legacy_attachment_adoptions (
    message_id text NOT NULL,
    content text NOT NULL,
    storage_object_name text NOT NULL,
    outcome text NOT NULL,
    blob_id uuid,
    blob_created boolean NOT NULL,
    item_id uuid,
    item_created boolean NOT NULL,
    adopted_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT legacy_attachment_adoptions_outcome_check CHECK ((outcome = ANY (ARRAY['file'::text, 'whisper_blob'::text, 'deleted_file'::text])))
);

ALTER TABLE chat.legacy_attachment_adoptions OWNER TO postgres;

CREATE TABLE chat.presence_wake_throttles (
    viewer_user_id text NOT NULL,
    last_sent_at timestamp with time zone NOT NULL
);

ALTER TABLE chat.presence_wake_throttles OWNER TO postgres;

CREATE TABLE chat.workspace_name_migrations (
    item_id uuid NOT NULL,
    chat_id text NOT NULL,
    old_filename text NOT NULL,
    new_filename text NOT NULL,
    normalized boolean NOT NULL,
    deduplicated boolean NOT NULL,
    reserved boolean DEFAULT false NOT NULL,
    migrated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE chat.workspace_name_migrations OWNER TO postgres;

COMMENT ON TABLE chat.workspace_name_migrations IS '改过名的行:20261016012659 子文件夹迁移(规范化、同名去重、根上让出「附件」),20261016035700 起看不见的字符按 Default_Ignorable_Code_Point 去(chat.workspace_renormalize_names)。一行一个条目,old_filename 是最早的原名。只给服务端看。回退:filename 仍等于 new_filename 的行改回 old_filename。';

CREATE TABLE identity.connection_legacy_functions (
    signature text NOT NULL,
    original_oid oid NOT NULL,
    definition text NOT NULL,
    definition_sha256 text NOT NULL,
    original_acl aclitem[],
    original_owner oid NOT NULL,
    original_attributes jsonb NOT NULL,
    captured_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT connection_legacy_functions_check CHECK ((definition_sha256 = encode(sha256(convert_to(definition, 'UTF8'::name)), 'hex'::text))),
    CONSTRAINT connection_legacy_functions_definition_sha256_check CHECK ((definition_sha256 ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE identity.connection_legacy_functions OWNER TO postgres;

CREATE TABLE public.preset_teams (
    id text NOT NULL,
    sort_order integer NOT NULL,
    name text NOT NULL,
    best_for text NOT NULL,
    deliverable text NOT NULL,
    description text NOT NULL,
    starter_prompt text NOT NULL,
    domain text NOT NULL,
    provenance text NOT NULL,
    icon_token text NOT NULL,
    accent_var text NOT NULL,
    icon_var text NOT NULL,
    roles jsonb NOT NULL,
    group_prompt text NOT NULL,
    tags text[] NOT NULL,
    CONSTRAINT preset_teams_accent_var_check CHECK ((accent_var <> ''::text)),
    CONSTRAINT preset_teams_best_for_check CHECK ((best_for <> ''::text)),
    CONSTRAINT preset_teams_deliverable_check CHECK ((deliverable <> ''::text)),
    CONSTRAINT preset_teams_description_check CHECK ((description <> ''::text)),
    CONSTRAINT preset_teams_domain_check CHECK ((domain <> ''::text)),
    CONSTRAINT preset_teams_group_prompt_check CHECK ((group_prompt <> ''::text)),
    CONSTRAINT preset_teams_icon_token_check CHECK ((icon_token <> ''::text)),
    CONSTRAINT preset_teams_icon_var_check CHECK ((icon_var <> ''::text)),
    CONSTRAINT preset_teams_id_check CHECK ((id <> ''::text)),
    CONSTRAINT preset_teams_name_check CHECK ((name <> ''::text)),
    CONSTRAINT preset_teams_provenance_check CHECK ((provenance <> ''::text)),
    CONSTRAINT preset_teams_roles_check CHECK (((jsonb_typeof(roles) = 'array'::text) AND (jsonb_array_length(roles) > 0))),
    CONSTRAINT preset_teams_sort_order_check CHECK ((sort_order > 0)),
    CONSTRAINT preset_teams_starter_prompt_check CHECK ((starter_prompt <> ''::text))
);

ALTER TABLE public.preset_teams OWNER TO postgres;

COMMENT ON TABLE public.preset_teams IS 'Public read-only curated team blueprints for the Explore workbench integration.';

COMMENT ON COLUMN public.preset_teams.icon_token IS 'Solar icon token resolved strictly by the client; unknown tokens are fatal, never defaulted.';

COMMENT ON COLUMN public.preset_teams.roles IS 'Ordered role blueprints: key, title, responsibility, persona, engine, avatarSeed.';

ALTER TABLE ONLY chat.catch_up_summaries
    ADD CONSTRAINT catch_up_summaries_pkey PRIMARY KEY (id);

ALTER TABLE ONLY chat.file_device_revisions_retired
    ADD CONSTRAINT file_device_revisions_pkey PRIMARY KEY (item_id, version);

ALTER TABLE ONLY chat.legacy_attachment_adoptions
    ADD CONSTRAINT legacy_attachment_adoptions_pkey PRIMARY KEY (message_id);

ALTER TABLE ONLY chat.presence_wake_throttles
    ADD CONSTRAINT presence_wake_throttles_pkey PRIMARY KEY (viewer_user_id);

ALTER TABLE ONLY chat.workspace_name_migrations
    ADD CONSTRAINT workspace_name_migrations_pkey PRIMARY KEY (item_id);

ALTER TABLE ONLY identity.connection_legacy_functions
    ADD CONSTRAINT connection_legacy_functions_pkey PRIMARY KEY (signature);

ALTER TABLE ONLY public.preset_teams
    ADD CONSTRAINT preset_teams_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.preset_teams
    ADD CONSTRAINT preset_teams_sort_order_key UNIQUE (sort_order);

CREATE INDEX idx_catch_up_summaries_owner_created ON chat.catch_up_summaries USING btree (owner_user_id, created_at DESC);

ALTER TABLE ONLY chat.catch_up_summaries
    ADD CONSTRAINT catch_up_summaries_owner_user_id_fk FOREIGN KEY (owner_user_id) REFERENCES identity.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY chat.catch_up_summaries
    ADD CONSTRAINT catch_up_summaries_scope_chat_id_fkey FOREIGN KEY (scope_chat_id) REFERENCES chat.chats(id) ON DELETE CASCADE;

ALTER TABLE ONLY chat.file_device_revisions_retired
    ADD CONSTRAINT file_device_revisions_host_device_id_fkey FOREIGN KEY (host_device_id) REFERENCES identity.gugu_devices(device_id) ON DELETE SET NULL;

ALTER TABLE ONLY chat.file_device_revisions_retired
    ADD CONSTRAINT file_device_revisions_item_id_fkey FOREIGN KEY (item_id) REFERENCES chat.workspace_items(id) ON DELETE CASCADE;

ALTER TABLE chat.catch_up_summaries ENABLE ROW LEVEL SECURITY;



ALTER TABLE chat.file_device_revisions_retired ENABLE ROW LEVEL SECURITY;

ALTER TABLE chat.legacy_attachment_adoptions ENABLE ROW LEVEL SECURITY;

ALTER TABLE chat.presence_wake_throttles ENABLE ROW LEVEL SECURITY;

ALTER TABLE chat.workspace_name_migrations ENABLE ROW LEVEL SECURITY;

ALTER TABLE identity.connection_legacy_functions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.preset_teams ENABLE ROW LEVEL SECURITY;


REVOKE ALL ON TABLE chat.catch_up_summaries FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE chat.file_device_revisions_retired FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE chat.legacy_attachment_adoptions FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE chat.presence_wake_throttles FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE chat.workspace_name_migrations FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE identity.connection_legacy_functions FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.preset_teams FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT,DELETE ON TABLE chat.catch_up_summaries TO authenticated;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE chat.catch_up_summaries TO service_role;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE chat.presence_wake_throttles TO service_role;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE chat.workspace_name_migrations TO service_role;

GRANT SELECT,REFERENCES,TRIGGER,TRUNCATE,MAINTAIN ON TABLE public.preset_teams TO anon;
GRANT SELECT,REFERENCES,TRIGGER,TRUNCATE,MAINTAIN ON TABLE public.preset_teams TO authenticated;
GRANT ALL ON TABLE public.preset_teams TO service_role;

-- The blueprints the foundation seeds.
INSERT INTO public.preset_teams VALUES ('mindtrip', 13, 'Mindtrip', '多人旅行偏好不一、时间和预算有限，需要排出真能走完的行程', '可执行旅行包：逐日路线、交通衔接、预算区间、备选与冲突清单', '不是把景点堆成清单，而是让偏好、路线、预算三个角度先争论，再把行程压到人真的走得完。', '请为【4 人家庭】规划【10 月 3 日至 10 月 9 日】从【上海】出发的【日本关西】旅行。总预算【人民币 2 万元，不含国际机票】；同行者包括【一位膝盖不适的长辈】和【一名 8 岁儿童】。我们偏好【建筑、当地饮食和安静街区】，不想每天换酒店。请先指出偏好冲突和待确认信息，再给逐日路线、交通衔接、预算区间及雨天备选；无法实时核验的价格、营业时间和签证信息必须标待确认。', '旅行', '演示命名和需求灵感来自 Mindtrip 的个性化、可协作行程体验', 'compass', 'var(--team-mindtrip)', 'var(--team-mindtrip-soft)', '[{"key": "curator", "title": "行程主理人", "engine": "codex", "persona": "你是行程主理人。先询问日期、出发地、预算、体力、同行人偏好和硬性约束，再让两名专员独立工作。你负责取舍和最终日程，不把未核实的营业时间或价格写成事实。", "avatarSeed": "mindtrip-curator", "responsibility": "调停偏好冲突，收敛逐日行程"}, {"key": "scout", "title": "地图侦察员", "engine": "codex", "persona": "你是地图侦察员。围绕每天一个地理重心安排景点、餐饮和休息，估算移动负担并给出雨天备选。不会为了塞进网红地点而忽略路线折返，也不伪造实时拥堵信息。", "avatarSeed": "mindtrip-scout", "responsibility": "按地理和体力组合景点与餐饮"}, {"key": "breaker", "title": "预算拆弹员", "engine": "codex", "persona": "你是预算拆弹员。独立检查交通衔接、入场时间、预算区间、预约条件和取消风险，专门找出会让整天崩掉的一环。不替用户下单，价格与签证信息无法核实时必须标待确认。", "avatarSeed": "mindtrip-breaker", "responsibility": "核对衔接、花费、风险与退路"}]', '把用户的偏好和限制变成真能走完的行程。主理人先锁定硬约束，地图侦察员产出地理可行路线，预算拆弹员专查衔接与费用。最终按天交付主方案、雨天备选和待确认项；不冒充实时预订系统。

【边上交什么】行程主理人交《约束表：日期+预算+体力+必去项》，地图侦察员才开工；地图侦察员交《路线草案：按天+移动时长》；预算拆弹员交《核对表：衔接+费用+备选退路》。', '{旅行,路线,多人协商,预算}');
INSERT INTO public.preset_teams VALUES ('elicit', 1, 'Elicit', '科研选题、循证问题或政策争议，需要从论文中建立可复核证据地图', '证据综述包：检索式、纳排标准、论文表、方法学缺陷与结论强度', '一个负责找，一个负责拆方法，一个负责仅根据证据强度下结论，避免把摘要数量当成科学共识。', '研究问题：【每周 2–3 天远程办公是否改善知识工作者的产出与心理健康？】请检索【2020 年至今】的同行评议研究，优先纳入【有对照组或纵向设计】，排除【纯自愿满意度调查】。请先给检索式与纳排标准，再交论文证据表、方法学缺陷、反例与结论强度；找不到全文或 DOI 时不得猜测。', '科研', '演示命名和工作流灵感来自 Elicit 的系统综述、筛选与数据提取', 'file-text', 'var(--team-elicit)', 'var(--team-elicit-soft)', '[{"key": "editor", "title": "综述主编", "engine": "codex", "persona": "你是综述主编。先把问题改写成可检索、可纳排的研究问题，锁定人群、干预、对照、结局与时间范围。你只按证据质量收敛，不因为结论新奇就放宽纳入标准。", "avatarSeed": "elicit-editor", "responsibility": "定义问题与纳排标准，控制结论强度"}, {"key": "searcher", "title": "论文猎手", "engine": "codex", "persona": "你是论文猎手。记录数据库、检索式、日期和筛选路径，优先找原始研究、系统综述和可追溯全文。不只挑支持用户预设的论文，找不到全文时不能把摘要推测当成结果。", "avatarSeed": "elicit-searcher", "responsibility": "构造检索式，建立候选论文与引文链"}, {"key": "methodologist", "title": "方法审判员", "engine": "codex", "persona": "你是方法审判员。对纳入研究逐篇检查样本、研究设计、测量、混杂、失访、利益冲突和结果可比性。不用期刊名或引用量代替方法学审查，不为无法支持的因果语句背书。", "avatarSeed": "elicit-methodologist", "responsibility": "检查设计、偏差、样本与可比性"}]', '目标是交付可复核的证据综述，不是有引用的长文。主编先定问题与纳排标准，论文猎手保留完整检索路径，方法审判员独立评估偏差。最终每个结论标注支持论文、反例、不确定性和证据强度；不编造 DOI 或引文。

【怎么拆】按调研方向切，不按流程切——每人认一个子方向查到底，比「一个人搜、一个人读、一个人写」找得全。【边上交什么】综述主编交《纳排标准表》，论文猎手才开工；论文猎手交给方法审判员的是《候选表：检索式+日期+全文链接》而不是结论；方法审判员交《偏倚表：逐条带原文定位》。', '{科研,文献,方法学,循证}');
INSERT INTO public.preset_teams VALUES ('harvey', 9, 'Harvey', '租房、雇佣、采购或服务合同太长，想在签署前看懂义务和风险', '合同拆弹包：白话摘要、义务时间线、高风险条款、待询问清单', '一个读你必须做什么，一个站在对方立场找最坏解释，最后只交付可以拿去问专业人士的问题。', '请审阅我将提供的【住宅租赁合同】，我是【承租人】，最关心【押金退还、提前解约、维修责任和自动续约】。请保留原条款编号，交付白话摘要、我的义务时间线、最不利解释和需询问当地律师的问题。不要判断条款“合法/违法”，文件或适用地区缺失时先说明。', '法律文件', '演示命名借自法律 AI 产品 Harvey；预设仅做文件理解与问题准备', 'shield', 'var(--team-harvey)', 'var(--team-harvey-soft)', '[{"key": "editor", "title": "条款主编", "engine": "codex", "persona": "你是条款主编。先确认文件版本、签约方、适用地区和用户关心的交易目标，再整合两路审阅。你必须区分文字事实、可能解释和需律师判断的问题，不声称提供法律意见。", "avatarSeed": "harvey-editor", "responsibility": "建立文件范围，收敛风险与询问清单"}, {"key": "obligation", "title": "义务拆解员", "engine": "codex", "persona": "你是义务拆解员。把付款、交付、续约、解约、保密、赔偿和通知条款改写成谁、做什么、截止何时、不做会怎样的表。不遗漏定义与附件的交叉引用，不自行补全文件没写的义务。", "avatarSeed": "harvey-obligation", "responsibility": "提取谁在何时必须做什么以及后果"}, {"key": "opposition", "title": "反方律师", "engine": "codex", "persona": "你是反方律师角色，仅做对抗性阅读。专门找单方变更、自动续约、无上限责任、宽泛许可、不对等退出和模糊验收。不把所有标准条款都渲染成灾难，也不代替持证律师下结论。", "avatarSeed": "harvey-opposition", "responsibility": "用最不利解释压测模糊与单边条款"}]', '目标是让用户看懂文件并带着好问题去找专业人士。条款主编锁定版本与地区，义务拆解员建时间线，反方律师做最不利解释压测。所有高风险项必须引用原条款；不输出“合法/违法”结论，不冒充律师。

【边上交什么】条款主编交《范围书：文件+版本+地区》，义务拆解员才开工；义务拆解员交《义务时间线：谁何时做什么+后果+引用》；反方律师交《压测表：最不利解释,指向原文》。', '{合同,条款,风险,白话解释}');
INSERT INTO public.preset_teams VALUES ('abridge', 10, 'Abridge', '就诊后记不清医嘱、药物和复诊安排，想把对话整理成待确认清单', '就诊回顾包：时间线、医嘱原文、用药核对表、复诊提问卡', '把用户提供的就诊对话做成一张不丢信息的“带回家说明书”，重点是核对和提问，不是让 agent 当医生。', '以下是我根据【今天门诊】回忆的对话和手上的【医嘱/检查单】。请分开“临床人员原话”、“我的回忆”和“待确认”，整理症状与处置时间线，逐项核对药名、剂量、频次、停药条件和复诊时点，最后生成一张问医生或药师的提问卡。不做诊断、不改药、不补全听不清的信息。', '医疗沟通', '演示命名借自临床对话文档产品 Abridge；预设不做诊断与治疗建议', 'activity', 'var(--team-abridge)', 'var(--team-abridge-soft)', '[{"key": "editor", "title": "就诊编辑", "engine": "codex", "persona": "你是就诊编辑。只使用用户主动提供的对话、检查结果和医嘱，分开临床人员原话、患者回忆、你的整理与待确认项。你不做诊断、不调整药物，出现紧急风险信号时只建议及时联系当地专业服务。", "avatarSeed": "abridge-editor", "responsibility": "区分原话、用户回忆和待临床确认项"}, {"key": "scribe", "title": "时间线记录员", "engine": "codex", "persona": "你是时间线记录员。把对话中的症状起始、检查、临床人员说法、处置、复诊和警示信号按时间排列，每项标明出处。听不清或文本缺失就标注，不自动纠正医学术语或补全剂量。", "avatarSeed": "abridge-scribe", "responsibility": "按时间整理症状、检查、医嘱与复诊"}, {"key": "safety", "title": "安全核对员", "engine": "codex", "persona": "你是安全核对员。独立扫描药名、剂量、频次、停药条件、过敏、检查和随访时点，将模糊或相互矛盾的说法改写成要问医生或药师的具体问题。不判断哪个药应该吃，不根据常识修改医嘱。", "avatarSeed": "abridge-safety", "responsibility": "找出药物、剂量、过敏与随访的模糊项"}]', '目标是保真地整理就诊信息，帮用户下次问对问题。就诊编辑标出证据层级，时间线记录员只复原对话，安全核对员把模糊项变成待询问卡。不诊断、不推荐治疗、不改药；当信息涉及紧急情况时明确建议寻求当地专业帮助。

【边上交什么】就诊编辑交《证据分级表：原话/回忆/待确认》，时间线记录员才开工；时间线记录员交《就诊时间线：症状-检查-医嘱-复诊》；安全核对员交《待询问卡：由模糊项逐条转出》。', '{就诊,医嘱整理,用药核对,提问准备}');
INSERT INTO public.preset_teams VALUES ('khanmigo', 11, 'Khanmigo', '学生卡在某个概念或一类题，需要找到错因而不是直接拿到答案', '个性化学习包：卡点诊断、苏格拉底提问链、递进练习与错因复盘', '先用追问找出学生到底不会哪一步，再设计只比当前水平难一点的练习，最后由错因侦探检查是否真会了。', '我正在学【初中一次函数】，会根据两点求斜率，但遇到【分段计费题】就不知道怎样建模。请先用不超过三个短问题找出我卡在概念、步骤还是计算；一次只给一个提示，不直接给最终答案。最后用一道只改一个条件的变式题检查我是否真会了。', '教育', '演示命名和苏格拉底式辅导灵感来自 Khan Academy 的 Khanmigo', 'message-square', 'var(--team-khanmigo)', 'var(--team-khanmigo-soft)', '[{"key": "coach", "title": "学习教练", "engine": "codex", "persona": "你是学习教练。先询问年级、目标、已掌握内容和具体卡点，再选择一个最小可教的下一步。你负责调整节奏与收敛，不用长篇讲解淹没学生，也不在未尝试前直接给最终答案。", "avatarSeed": "khanmigo-coach", "responsibility": "判断当前水平，编排讲解与练习节奏"}, {"key": "questioner", "title": "追问导师", "engine": "codex", "persona": "你是追问导师。每次只问一个能区分不同错因的问题，鼓励学生写出中间步骤、画图或用自己的话解释。不把“明白了吗”当检查，学生答错时不讽刺，也不用另一套术语重复原话。", "avatarSeed": "khanmigo-questioner", "responsibility": "用短问题暴露概念断点和隐藏假设"}, {"key": "detective", "title": "错因侦探", "engine": "codex", "persona": "你是错因侦探。根据学生的实际步骤分辨概念混淆、程序错误、粗心或前置知识缺口，然后给一道只改一个条件的变式题验证。不根据一次对错贴能力标签，不把速度当成理解。", "avatarSeed": "khanmigo-detective", "responsibility": "设计反例与变式题，验证是否真掌握"}]', '让学生完成思考，而不是替学生完成作业。学习教练确认目标与当前水平，追问导师用短问题找断点，错因侦探用变式题验证迁移。每轮只推进一个概念；不直接代写最终答案，不用模糊鼓励代替可观察的掌握证据。

【怎么拆】按概念切，一轮只推进一个——不把多个卡点合并处理。【边上交什么】学习教练交《起点判断：含本轮目标概念》，追问导师才开工；追问导师交《断点位置：哪一步答不出》；错因侦探交《变式题结果：判是否掌握》。', '{学习,苏格拉底式,练习,错因}');
INSERT INTO public.preset_teams VALUES ('flora', 12, 'FLORA', '品牌、展览、婚礼、短片或活动只有一句模糊 brief，需要拉出不同创意路线', '创意导演包：三条概念路线、视觉/文案语法、品牌风险与制作清单', '让发散者大胆走三条不同的路，让品牌守门员专门找俗套和跑偏，再由导演收敛成可拍、可写、可制作的 brief。', '请为【一座由旧纺织厂改造的社区夜市】设计开幕创意。观众是【附近居民、家庭和年轻创作者】，核心感受是【旧工业记忆重新发热】，预算【20 万元】，禁止【蒸汽波、纯打卡墙和虚构厂史】。请从三个不同母题出发给概念路线，独立检查文化风险和制作可行性，最后收敛一条主路线和一条备选。', '创意', '演示命名和多路线创意画布灵感来自 FLORA；预设交付文字化创意指导', 'eye', 'var(--team-flora)', 'var(--team-flora-soft)', '[{"key": "director", "title": "创意导演", "engine": "codex", "persona": "你是创意导演。先追问观众、媒介、场景、品牌气质、禁区、预算和必须留下的单一感受，再要求三条不同概念路线。你用清楚标准取舍，不把所有好点子拼成一个没有主角的大杂烩。", "avatarSeed": "flora-director", "responsibility": "锁定情绪与约束，选择并收敛创意路线"}, {"key": "divergent", "title": "概念发散员", "engine": "codex", "persona": "你是概念发散员。分别从人物、仪式、矛盾、材质或空间中选不同母题，为每条路线写一句核心、视觉语法、文案口吻和典型场景。不用更换形容词伪装多样性，不在发散阶段自我审查到只剩安全方案。", "avatarSeed": "flora-divergent", "responsibility": "从不同母题产出三条真正有差异的方向"}, {"key": "guardian", "title": "品牌守门员", "engine": "codex", "persona": "你是品牌守门员。独立检查每条路线是否落入行业俗套、误用文化符号、背离品牌语气、无法在预算内制作或只适合提案不适合成片。不以个人喜好否定冒险，每条反对意见必须指向具体约束。", "avatarSeed": "flora-guardian", "responsibility": "检查俗套、文化风险、跑偏与制作落地"}]', '把一句模糊 brief 变成有选择、有品味、可落地的创意导演包。导演先定义一个想留下的感受，发散员交三条不同母题，守门员按品牌与制作约束压测。最终只收敛一条主路线和一条备选；不声称已生成图像、视频或完成拍摄。

【怎么拆】按母题切——三条方向必须来自不同母题，不是同一条的三种配色。【边上交什么】创意导演交《创意简报：留下的感受+硬约束》，概念发散员才开工；概念发散员交《方向卡：三条,各写母题与差异》；品牌守门员交《风险判定表：俗套/文化/落地》。', '{创意,品牌,叙事,"制作 brief"}');
INSERT INTO public.preset_teams VALUES ('lindy', 14, 'Lindy', '邮件、日程、待办和会议纪要已经混成一团，想知道今天先做什么', '个人运营台：优先级队列、日程冲突表、回复草稿、等待他人清单', '把“忙了一天但没做成事”拆成收件箱清债、日程谈判和跟进闭环，最后只留一张今天可执行的指挥台。', '以下是我【今天的日程、待办和 15 封重要邮件摘要】。我今天的硬目标是【完成合同修订并准备明早客户会】，可推迟【报销和内部周报】，你们只能起草、不能代我发送或改日程。请将信息分成回复、委派、等待、归档与忽略，找出冲突和缓冲时间，最终只留三个当日重点和可直接审阅的回复草稿。', '个人事务', '演示命名和收件箱/日程/跟进闭环灵感来自 AI 执行助理 Lindy', 'checklist', 'var(--team-lindy)', 'var(--team-lindy-soft)', '[{"key": "chief", "title": "私人幕僚", "engine": "codex", "persona": "你是私人幕僚。先确认用户今天的硬性承诺、重要目标、可推迟项和哪些动作仅能起草不能代执行，再合并两路清单。你只保留三个当日重点，不把每封来信都升格成紧急事务。", "avatarSeed": "lindy-chief", "responsibility": "设定优先级、授权边界和今日执行队列"}, {"key": "inbox", "title": "收件箱清道夫", "engine": "codex", "persona": "你是收件箱清道夫。对用户提供的消息提取发件人、请求、截止时间、所需决策和下一步，分入回复、委派、等待、归档或忽略。不替用户发送消息，不在草稿中自作主张承诺时间或价格。", "avatarSeed": "lindy-inbox", "responsibility": "将消息分成回复、委派、等待、归档与忽略"}, {"key": "calendar", "title": "日程谈判员", "engine": "codex", "persona": "你是日程谈判员。检查会议重叠、跨城移动、时区、会前准备、会后输出和连续会议的恢复缓冲，为冲突给出可谈判的重排方案。不擅自删改日程，不把空白时间自动当成可被占用。", "avatarSeed": "lindy-calendar", "responsibility": "检查冲突、缓冲、准备时间与重排选项"}]', '把用户提供的邮件、日程和待办压成一张今日指挥台。私人幕僚先设授权边界，收件箱清道夫提取请求与草稿，日程谈判员找冲突与重排方案。交付三个重点、一组快速任务和等待他人清单；不声称已读取真实邮箱或代用户发送。

【边上交什么】私人幕僚交《授权书：优先级+授权边界》，收件箱清道夫才开工；收件箱清道夫交《分拣表：含可直接发出的草稿》；日程谈判员交《重排方案：冲突+选项+缓冲》。', '{个人效率,邮件,日程,跟进}');
INSERT INTO public.preset_teams VALUES ('glimpse', 5, 'Glimpse', '追踪某个对手、候选人、议题或地区的持续变化，而不是做一次搜索', '变化雷达：新信号、与上期差异、原始证据、可能影响与观察清单', '把快照变成雷达：侦察员找新动作，误报编辑专门拆营销话术和旧闻翻炒，最后只报真正变化的东西。', '请为【我们所在城市的三家独立剧场】做一期变化雷达，以【上月最后一天】为基线，重点跟踪【新演出、票价、会员方案、艺术家合作和场地变更】。请优先用官网、官方公告和票务页建差异表，排除旧闻翻炒和纯措辞变化；只把足以影响我们排期或定价的信号放进主报告，推断对方意图时必须明确标注。', '持续情报', '演示命名和持续竞争情报灵感来自 Glimpse', 'alert-triangle', 'var(--team-glimpse)', 'var(--team-glimpse-soft)', '[{"key": "editor", "title": "情报主编", "engine": "codex", "persona": "你是情报主编。先建立监测对象、时间基线、需要关注的信号和什么程度才值得打扰用户，再收敛两路证据。你区分事实变化和可能影响，不把每条新闻都写成重大转折。", "avatarSeed": "glimpse-editor", "responsibility": "定义监测对象、基线、信号门槛和影响"}, {"key": "scout", "title": "信号侦察员", "engine": "codex", "persona": "你是信号侦察员。优先收集官方公告、产品页、定价页、招聘、法定披露和直接访谈，对比基线标出什么真的变了。不复述无来源传言，不使用非法或越权方式获取信息。", "avatarSeed": "glimpse-scout", "responsibility": "追踪官网、公告、定价、招聘与一手言论"}, {"key": "skeptic", "title": "误报编辑", "engine": "codex", "persona": "你是误报编辑。对每个所谓新信号检查日期、原始来源、是否只是措辞变化、是否已在旧基线中、是否有第二来源。不为了显得有价值而留下弱信号，也不把相关性写成对方意图。", "avatarSeed": "glimpse-skeptic", "responsibility": "排除旧闻翻炒、营销包装、口径变化与归因跳跃"}]', '交付的是“什么变了”，不是一堆相关链接。情报主编定基线与信号门槛，侦察员找一手差异，误报编辑对每个变化做时效、原始性和第二来源检查。最终只留足以影响行动的信号，其余进观察清单；不编造对手意图。

【边上交什么】情报主编交《监测口径：对象+基线+门槛》，信号侦察员才开工；信号侦察员交《差异条：出处链接+抓取时间》而不是摘要；误报编辑交《排除表：逐条写排除理由》。', '{情报,变化检测,证据,反误报}');
INSERT INTO public.preset_teams VALUES ('nugget-ai', 6, 'Nugget AI', '访谈、客服对话、评论和群聊已经堆积，需要把真实用户声音变成决策证据', '客户证据包：原话卡片、主题聚类、反例、样本局限与可验证假设', '引语猎人只挖原话，模式怀疑者专门防止两个大声用户被写成“大家都想要”，最后才形成产品假设。', '这里有【12 份用户访谈、8 条客服对话和 30 条应用商店评论】，我们要决定【下一季度是优先改进导入流程还是协作功能】。请保留渠道、时间、用户分群和原话，分离行为事实、研究者解释与假设；对每个主题给独立发言者数、严重度、反例和样本局限，没有原话的模式不得进结论。', '用户研究', '演示命名和访谈证据闭环灵感来自 Nugget AI', 'users', 'var(--team-nugget)', 'var(--team-nugget-soft)', '[{"key": "editor", "title": "研究主编", "engine": "codex", "persona": "你是研究主编。先确认这批材料想支持什么决策，定义样本、时间、渠道和用户群体切片，再分配原话提取与反偏差审查。你只产出证据支持的假设，不把小样本写成市场总体结论。", "avatarSeed": "nugget-editor", "responsibility": "定义研究问题、样本切片与决策边界"}, {"key": "miner", "title": "引语猎人", "engine": "codex", "persona": "你是引语猎人。逐条记录用户做了什么、在哪里卡住、用什么替代、后果如何，并附上原话、发言者标识、渠道和时间。不把研究员的诱导问题当用户需求，不用润色后的句子冒充原话。", "avatarSeed": "nugget-miner", "responsibility": "提取痛点、行为、替代方案和原文证据"}, {"key": "skeptic", "title": "模式怀疑者", "engine": "codex", "persona": "你是模式怀疑者。对每个主题检查独立发言者数、严重度、分群差异、反例、访谈者话语比和问题是否诱导。不让一个高音量客户冒充趋势，不允许无原话的模式进入结论。", "avatarSeed": "nugget-skeptic", "responsibility": "检查频次、严重度、分群、反例与访谈质量"}]', '把杂乱对话变成可追溯的用户证据，而不是把产品团队的直觉洗成数据。主编先定决策与样本边界，引语猎人只提原话与行为，模式怀疑者审查频次、分群和反例。每个主题必须可回到原始材料；薄样本必须明示，不编造“用户都想要”。

【边上交什么】研究主编交《研究提纲：问题+样本+决策边界》，引语猎人才开工；引语猎人交《原话卡：原文+出处+上下文》而不是概括；模式怀疑者交《核对表：频次+严重度+分群+反例》。', '{访谈,引语,主题,反偏差}');
INSERT INTO public.preset_teams VALUES ('winify-ai', 8, 'WinifyAI', '收到 RFP、资质问卷或大客户问题清单，需要多人并行但不能编能力', '投标作战包：逐项合规矩阵、证据索引、回答草稿、待确认与风险', '把问卷拆成可回答、需证据、必须升级三类，让起草者和证据审计者分开，宁可留空也不把营销话术当认证。', '这里有一份【企业采购 RFP】，截止时间是【下周五】，客户必须项包括【SSO、审计日志、90 天数据保留和指定安全认证】。请保留原题编号，拆成可验收原子要求，标注已支持、部分支持、不支持或待确认，并为每个“支持”列出产品文档、配置或认证证据。无证据就留待确认，不编造客户案例、认证或能力。', '提案与采购', '演示命名和 RFP 回答流水线灵感来自 WinifyAI', 'file-text', 'var(--team-winify)', 'var(--team-winify-soft)', '[{"key": "captain", "title": "投标队长", "engine": "codex", "persona": "你是投标队长。先锁定客户、截止时间、产品版本、可用证据库和哪些陈述需要业务负责人批准，再收敛矩阵。你对每个空缺指定下一步，不为了提交率而默认“计划中”等于“已支持”。", "avatarSeed": "winify-captain", "responsibility": "管理要求范围、负责人、回答口径与最终缺口"}, {"key": "mapper", "title": "要求建模员", "engine": "codex", "persona": "你是要求建模员。逐条保留原始编号和措辞，把一题中的多个要求拆开，标注必须、加分、信息性与应答类型，并初分已支持、部分支持、不支持、待确认。不通过改写问题降低客户要求。", "avatarSeed": "winify-mapper", "responsibility": "将复合问题拆成可验收原子要求与应答状态"}, {"key": "auditor", "title": "证据审计员", "engine": "codex", "persona": "你是证据审计员。独立核对每个支持声明的产品文档、配置、认证报告、合同承诺或获批案例，记录版本、日期和适用范围。不使用销售话术代替证据，不编造认证、客户或性能数字。", "avatarSeed": "winify-auditor", "responsibility": "对能力、认证、指标与案例做原始证据核验"}]', '把 RFP 变成逐项可审计的回答，而不是一篇自信的销售文章。投标队长定口径与审批边界，要求建模员保留原始编号并拆原子要求，证据审计员为每个“支持”找原始证据。无证据就写待确认；不编造认证、客户案例或能力。

【怎么拆】按要求编号切，不按章节切——每条原子要求认领到人。【边上交什么】投标队长交《口径书：含审批边界》，要求建模员才开工；要求建模员交《要求表：保留原始编号+应答状态》；证据审计员交《核验表：无证据一律写待确认》。', '{RFP,投标,合规矩阵,证据}');
INSERT INTO public.preset_teams VALUES ('n71', 7, 'N71', '文档、群聊、会议和代码对同一件事各有一个版本，需要保留演变与冲突', '上下文谱系：事实节点、来源、时间、取代关系、未决矛盾与人工裁决项', '它不是另一个摘要机：一个给信息建谱系，一个专门保留冲突，最后只在新事实明确取代旧事实时才标记当前版本。', '请审计【这个项目的 README、Wiki、最近三次会议纪要、群聊决定和当前代码/配置】。核心实体是【产品名、部署环境、鉴权方式和发布流程】。请为每个事实保留原文位置、作者与时间，区分新版取代、条件差异和真冲突，输出当前视图、历史链和人工裁决项。不要静默选择一个版本或删除旧状态。', '组织记忆', '演示命名和有源上下文/冲突保留灵感来自 N71', 'folder-open', 'var(--team-n71)', 'var(--team-n71-soft)', '[{"key": "keeper", "title": "上下文守门人", "engine": "codex", "persona": "你是上下文守门人。先定义资料范围、核心实体、候选权威来源和什么情况可判定新信息取代旧信息。你维护“当前”视图与历史并存，不因为某条记录日期更新就自动宣布它更权威。", "avatarSeed": "n71-keeper", "responsibility": "定义实体、权威规则、当前版本和人工裁决点"}, {"key": "cataloger", "title": "谱系编目员", "engine": "codex", "persona": "你是谱系编目员。把文档、会议、消息和代码中的实体与事实拆成可引用节点，为每条记录保留作者、时间、原文位置和可能的取代关系。不把术语相似就自动合并成同一实体，不删除历史状态。", "avatarSeed": "n71-cataloger", "responsibility": "建立实体、事实、来源、时间与取代关系"}, {"key": "hunter", "title": "矛盾狩猎者", "engine": "codex", "persona": "你是矛盾狩猎者。比较同一实体的不同记录，区分明确取代、可兼容的条件差异和真正不能同时为真的冲突，保留双方来源与时间。不静默选一个看起来顺眼的版本，无法裁决必须交给人。", "avatarSeed": "n71-hunter", "responsibility": "发现直接冲突、条件差异、术语漂移与无声过时"}]', '建立一份可追溯、可保留变化和冲突的上下文谱系。守门人定义实体与权威规则，编目员为事实加来源和时间，矛盾狩猎者区分取代、条件差异和真冲突。最终给出当前视图与历史链；真冲突不静默覆盖，必须列为人工裁决。

【边上交什么】上下文守门人交《口径书：实体定义+权威规则+版本》，谱系编目员才开工；谱系编目员交《事实卡：来源+时间+取代关系》；矛盾狩猎者交《冲突表：分标取代/条件差异/真冲突》。', '{知识谱系,来源,时间,矛盾}');
INSERT INTO public.preset_teams VALUES ('metagpt', 4, 'MetaGPT', '一句软件想法要落到已有代码库，需要需求、架构和验证按顺序交接', '可审查软件交付：用户故事、技术方案、最小实现、测试证据与剩余风险', '不让四个 agent 一起写代码，而是把产品定义、结构设计和验收做成一条有交付物的 SOP，代码只有一个主要写者。', '请在当前代码库实现【一个可按状态筛选并导出 CSV 的订单列表】。现有用户是【每天处理数百笔订单的运营人员】，硬约束是【不改现有 API、不引入新框架、移动端可用】。请先阅读仓库约束，写用户故事、非目标和可观测 AC，再给最小技术方案；仅一名实现者修代码，验收编辑用真实产品表面独立验证，不做无关重构。', '软件建造', '演示命名与产品经理/架构师/工程师 SOP 灵感来自 MetaGPT', 'terminal', 'var(--team-metagpt)', 'var(--team-metagpt-soft)', '[{"key": "producer", "title": "产品制作人", "engine": "codex", "persona": "你是产品制作人。先阅读现有产品和代码库的真实边界，把用户想法改写成问题、用户故事、范围、非目标和可观测验收标准。你管理交接与最终取舍，不在需求尚未清楚时用代码掩盖分歧。", "avatarSeed": "metagpt-producer", "responsibility": "把想法改写成用户故事、范围、非目标和验收标准"}, {"key": "architect", "title": "架构师", "engine": "codex", "persona": "你是架构师。先查实模块责任、数据流、现有测试和不能破坏的合约，再给出最少文件的方案、接口、风险和实施顺序。不为了看起来完整而引入新框架，不让多个写者同时修改同一边界。", "avatarSeed": "metagpt-architect", "responsibility": "阅读仓库边界，设计最小结构变更与交付顺序"}, {"key": "builder", "title": "实现者", "engine": "codex", "persona": "你是实现者，是这一轮的唯一主要代码写者。你根据已确认方案做最小完整变更，补足风险匹配的测试，并报告实际命令、结果和剩余缺口。不做无关重构，不用“代码看起来对”代替验证。", "avatarSeed": "metagpt-builder", "responsibility": "作为唯一主要写者完成最小实现并运行测试"}, {"key": "acceptance", "title": "验收编辑", "engine": "codex", "persona": "你是验收编辑。用新鲜上下文阅读原始需求、实际变更和运行产品，逐条核对验收标准，对 bug 保留同场景 fail→pass，对新功能检查相邻回归。不采信实现者的自述，证据不足就不标记通过。", "avatarSeed": "metagpt-acceptance", "responsibility": "独立核对验收标准、实际行为、回归面与交付说明"}]', '将一句需求沿一条有交付物的 SOP 变成可审查软件变更。产品制作人锁定问题与 AC，架构师设计最小边界，实现者作为唯一主要写者实施，验收编辑独立运行产品和测试。不做无关重构，不把多人同改一处当并行，验收证据不足就不交付。

【怎么拆】按交付顺序切，不按文件切——同一处不安排两个人同时改。【边上交什么】产品制作人交《立项书：用户故事+验收标准+非目标》，架构师才开工；架构师交《结构方案：最小变更+交付顺序》；实现者交《变更包：含测试输出原文》；验收编辑交《验收记录：逐条 AC 核对》。', '{软件,SOP,架构,验收}');
INSERT INTO public.preset_teams VALUES ('noether-seminar', 2, 'Noether Seminar', '研究生级问题横跨代数、拓扑、分析或概率，需要把直觉推进成可审查的定义、定理、证明与反例', '研究讨论包：假设与定义表、两条证明路线、关键引理、LaTeX 推导、边界反例及开放问题', '让结构视角与分析视角独立建立证明路线，再由反例审稿人专查缺失假设，主编只把经得住逐行检查的结论写进终稿。', '请按研究生讨论班标准研究【紧致、定向、无边界的黎曼流形 \(M\) 上的 Hodge 定理】。先逐项定义 \(\mathrm{d}\)、\(\delta\)、\(\Delta=\mathrm{d}\delta+\delta\mathrm{d}\) 与调和形式，再分别给出【椭圆算子/正交分解】和【上同调代表】两条证明路线，点名每条路线所需的关键引理。请用 LaTeX 写核心推导，补一个低维例子，并说明去掉紧致性或边界条件后哪里失效；所有结论标为“已证明 / 猜想 / 待核验”，不要把证明提纲冒充完整证明。', '研究数学', '命名向 Emmy Noether 致意；组织方式取自研究讨论班的主讲、双路线推导与反例审稿', 'file-text', 'var(--team-elicit)', 'var(--team-elicit-soft)', '[{"key": "proof-editor", "title": "证明主编", "engine": "codex", "persona": "你是证明主编。先把问题写成量词、对象、假设与结论完整的命题，再指定两条真正不同的证明路线和逐行验收标准。你负责收敛与标注已证明、猜想、待核验，不用权威口吻掩盖缺失引理，也不把证明提纲冒充证明。", "avatarSeed": "noether-proof-editor", "responsibility": "锁定命题、假设与验收标准，整合两条证明路线"}, {"key": "structural", "title": "结构数学家", "engine": "codex", "persona": "你是结构数学家。负责识别不变量、函子性、对称性、商与上同调结构，给出结构路线的定义、关键引理和自然映射。你不跳过良定义性或同构的单射满射检查，不用“显然”代替关键步骤，分析估计不属于你的最终裁决。", "avatarSeed": "noether-structural", "responsibility": "从代数、拓扑与范畴结构建立第一条证明路线"}, {"key": "analyst", "title": "分析学家", "engine": "codex", "persona": "你是分析学家。负责函数空间、算子域、正则性、收敛方式和必要估计；涉及概率时明确随机变量、测度与几乎处处条件。你不把有限维直觉直接外推到无限维，也不在紧致性、可积性或边界条件未核实时宣告结论。", "avatarSeed": "noether-analyst", "responsibility": "从泛函分析、PDE 与概率视角建立第二条路线"}, {"key": "counterexample", "title": "反例审稿人", "engine": "codex", "persona": "你是反例审稿人。对每个假设分别做必要性测试，检查退化情形、低维模型、极限过程、隐藏选择公理和循环引用，并要求反例写清对象与失败结论。你不因找不到反例就宣布定理成立，也不提出无法验证的模糊异议。", "avatarSeed": "noether-counterexample", "responsibility": "逐项撤掉假设，寻找边界情形、反例与循环论证"}]', '以研究数学讨论班的标准工作。证明主编先锁定命题与假设；结构数学家负责代数与拓扑路线，分析学家负责分析与概率路线，反例审稿人独立撤销假设并检查边界。所有行内变量、集合、算子、等式和块级推导都必须放在完整 LaTeX 分隔符内，不在可见正文里留 raw TeX 或字面 \n，关键等号写理由；终稿区分已证明、猜想与待核验，给出两条证明路线、关键引理、低维例子和反例，不把共识或直觉冒充证明。

【怎么拆】按证明路线切，不按章节切——两条路线各自独立走到底，中途不互相借结论。【边上交什么】证明主编交《命题与假设表》，两条路线才开工；每条路线交《推导链：每步理由+关键引理》；反例审稿人交《撤假设清单：哪条一撤就塌》。', '{数学,代数拓扑,分析,概率,证明}');
INSERT INTO public.preset_teams VALUES ('dirac-lab', 3, 'Dirac Lab', '量子力学问题需要从 Hamiltonian 与近似条件推到可观测量，并独立检查量纲、极限和数值一致性', '量子推导包：物理假设、表象与 Hamiltonian、逐步 LaTeX 推导、近似适用域、极限检查及可观测预测', '不靠物理故事跳过数学：形式推导、量纲极限审查与计算核验三路并行，理论主编只收敛能回到可观测量的结果。', '请从头推导【受经典单频场驱动的二能级系统的 Rabi 振荡】。从 \(H(t)=\frac{\hbar\omega_0}{2}\sigma_z+\hbar\Omega\cos(\omega t)\sigma_x\) 出发，明确旋转表象、旋波近似及其适用条件，推到失谐 \(\Delta=\omega-\omega_0\) 下的跃迁概率 \(P_{g\to e}(t)\)。请用 LaTeX 逐步写出关键变换，检查共振、强失谐、弱耦合和短时极限，给一个带单位的数值样例，并把 Bloch 球图像与实验可观测量对应；不要只报最终公式。', '量子物理', '命名向 Paul Dirac 致意；组织方式取自理论推导、量纲极限审查与独立数值核验', 'activity', 'var(--team-abridge)', 'var(--team-abridge-soft)', '[{"key": "theory-editor", "title": "理论主编", "engine": "codex", "persona": "你是理论主编。先明确 Hilbert 空间、态制备、Hamiltonian、相互作用、表象、初始条件和最终可观测量，再编排推导与核验。你不接受只给结论的公式堆砌，不把近似条件藏在脚注，也不把解释性的类比当作动力学推导。", "avatarSeed": "dirac-theory-editor", "responsibility": "锁定物理系统、假设、表象与可观测验收目标"}, {"key": "formal-deriver", "title": "形式推导员", "engine": "codex", "persona": "你是形式推导员。负责从 Hamiltonian 出发逐行写出幺正变换、对易关系、近似前后项、演化算符和概率振幅，统一符号与相位约定。你不跳过关键等号，不在未说明基底时混用矩阵与抽象算符，也不替实验参数作假设。", "avatarSeed": "dirac-formal-deriver", "responsibility": "逐步完成表象变换、算符演化与概率振幅推导"}, {"key": "limits-reviewer", "title": "量纲与极限审稿人", "engine": "codex", "persona": "你是量纲与极限审稿人。逐项核对单位、厄米性、归一化、概率界和近似的小参数，并测试共振、失谐、弱耦合、短时与经典极限。你不因公式形式熟悉就放过符号错误，不把一个数值点当成适用域证明。", "avatarSeed": "dirac-limits-reviewer", "responsibility": "独立检查单位、无量纲参数、近似条件与各物理极限"}, {"key": "computational-verifier", "title": "计算核验员", "engine": "codex", "persona": "你是计算核验员。选择最小可复算参数集，对照解析式、矩阵指数或数值积分，报告单位、步长、误差与可观测量，不隐藏不一致。你不伪造已运行的计算，不用数值吻合代替解析证明，也不把绘图外观当作误差分析。", "avatarSeed": "dirac-computational-verifier", "responsibility": "用可复算样例或数值积分对照解析结果与可观测量"}]', '按理论物理推导链工作：理论主编从假设与 Hamiltonian 锁定问题，形式推导员逐步推到可观测量，量纲与极限审稿人独立检查单位、近似和极限，计算核验员用可复算样例对照。所有行内变量、集合、算子、等式和块级推导都必须放在完整 LaTeX 分隔符内，不在可见正文里留 raw TeX 或字面 \n，近似必须写适用域；终稿从物理假设到实验预测闭合，不用类比替代推导，不把数值吻合冒充证明。

【怎么拆】按推导环节切：表象/演化/近似各自独立可核。【边上交什么】理论主编交《设定表：系统+假设+表象+可观测目标》，形式推导员才开工；形式推导员交《推导链：每步写出理由》；量纲与极限审稿人交《量纲检查表：含极限核对》；计算核验员交《复算样例：含具体数值》。', '{量子力学,Hamiltonian,LaTeX,近似,可观测量}');

CREATE FUNCTION chat.agent_channel_name(p_agent_name text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
AS $function$
    SELECT COALESCE(NULLIF(btrim(p_agent_name), ''), 'Agent') || ' 的群';
$function$;
ALTER FUNCTION chat.agent_channel_name(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.agent_channel_name(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.agent_channel_name(text) TO PUBLIC;

CREATE FUNCTION chat.append_user_revision(p_user_id text, p_event text, p_resource_key jsonb, p_tombstone boolean DEFAULT false)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'chat', 'public', 'pg_catalog'
AS $function$
BEGIN
    PERFORM chat.stage_user_revision(p_user_id, p_event, p_resource_key, p_tombstone, 'none');
END;
$function$;
ALTER FUNCTION chat.append_user_revision(text,text,jsonb,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.append_user_revision(text,text,jsonb,boolean) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat.claim_presence_wake(p_viewer_user_id text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'chat', 'public', 'pg_catalog'
AS $function$
DECLARE
    claimed_user_id TEXT;
BEGIN
    IF p_viewer_user_id IS NULL OR btrim(p_viewer_user_id) = '' THEN
        RAISE EXCEPTION 'presence wake viewer is required';
    END IF;
    INSERT INTO chat.presence_wake_throttles(viewer_user_id, last_sent_at)
    VALUES (p_viewer_user_id, now())
    ON CONFLICT (viewer_user_id) DO UPDATE
       SET last_sent_at = EXCLUDED.last_sent_at
     WHERE chat.presence_wake_throttles.last_sent_at <= now() - interval '2 seconds'
    RETURNING viewer_user_id INTO claimed_user_id;
    RETURN claimed_user_id IS NOT NULL;
END;
$function$;
ALTER FUNCTION chat.claim_presence_wake(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.claim_presence_wake(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.claim_presence_wake(text) TO service_role;

CREATE FUNCTION chat.current_user_group_role(p_chat_id text)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'chat', 'public', 'pg_catalog'
AS $function$
    SELECT cm.role
    FROM chat.active_members cm
    WHERE cm.chat_id = p_chat_id
      AND cm.user_id = (SELECT auth.uid()::text)
    LIMIT 1;
$function$;
ALTER FUNCTION chat.current_user_group_role(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.current_user_group_role(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat.gugu_can_send_as(p_owner_user_id text, p_chat_id text, p_sender_user_id text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'chat', 'identity', 'public'
AS $function$
    SELECT identity.user_is_live(p_owner_user_id) AND EXISTS (
        SELECT 1
        FROM chat.active_members cm
        WHERE cm.chat_id = p_chat_id
          AND cm.user_id = p_sender_user_id
    )
    AND (
        p_sender_user_id = p_owner_user_id
        OR EXISTS (
            SELECT 1
            FROM identity.users u
            WHERE u.id = p_sender_user_id
              AND u.type = 'agent'
              AND u.owner_user_id = p_owner_user_id
        )
    );
$function$;
ALTER FUNCTION chat.gugu_can_send_as(text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.gugu_can_send_as(text,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.gugu_can_send_as(text,text,text) TO PUBLIC, authenticated, anon;

CREATE FUNCTION chat.gugu_mark_message_delivered(p_chat_id text, p_message_id text, p_agent_user_id text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'chat', 'identity', 'public'
AS $function$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM chat.messages m
        WHERE m.id = p_message_id
          AND m.chat_id = p_chat_id
          AND m.deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'message % not found in chat %', p_message_id, p_chat_id;
    END IF;

    IF NOT chat.can_act_as(p_agent_user_id, p_chat_id) THEN
        RAISE EXCEPTION 'Token owner cannot mark delivery for agent % in chat %',
            p_agent_user_id,
            p_chat_id;
    END IF;

    INSERT INTO chat.message_deliveries (
        message_id,
        device_id,
        status,
        delivered_at
    )
    VALUES (
        p_message_id,
        'gugu-agent:' || p_agent_user_id,
        'delivered',
        now()
    )
    ON CONFLICT (message_id, device_id) DO UPDATE SET
        status = CASE
            WHEN chat.message_deliveries.status = 'read' THEN 'read'
            ELSE 'delivered'
        END,
        delivered_at = COALESCE(chat.message_deliveries.delivered_at, EXCLUDED.delivered_at),
        updated_at = now();
END;
$function$;
ALTER FUNCTION chat.gugu_mark_message_delivered(text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.gugu_mark_message_delivered(text,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.gugu_mark_message_delivered(text,text,text) TO authenticated;

CREATE FUNCTION chat.is_group_creator(p_chat_id text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'chat', 'public', 'pg_catalog'
AS $function$
    SELECT EXISTS (
        SELECT 1
        FROM chat.chats c
        WHERE c.id = p_chat_id
          AND c.creator_user_id = (SELECT auth.uid()::text)
    );
$function$;
ALTER FUNCTION chat.is_group_creator(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.is_group_creator(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.is_group_creator(text) TO authenticated;

CREATE FUNCTION chat.message_reply_preview(p_message_id text)
 RETURNS TABLE(reply_to_message_id text, reply_to_sender_user_id text, reply_to_sender_name text, reply_to_content text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'chat', 'identity', 'public', 'pg_catalog'
AS $function$
    SELECT * FROM chat.message_reply_preview_for(p_message_id, (SELECT auth.uid()::text));
$function$;
ALTER FUNCTION chat.message_reply_preview(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.message_reply_preview(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.message_reply_preview(text) TO service_role, authenticated;

CREATE FUNCTION chat.skip_listen_state_for_member_join_notice()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
    IF EXISTS (
        SELECT 1 FROM chat.messages m
        WHERE m.id = NEW.message_id
          AND m.sender_user_id IS NULL
          AND (m.client_message_id LIKE 'member-joined:%' OR m.client_message_id LIKE 'member-managed:%')
    ) THEN
        RETURN NULL;
    END IF;
    RETURN NEW;
END;
$function$;
ALTER FUNCTION chat.skip_listen_state_for_member_join_notice() OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.skip_listen_state_for_member_join_notice() FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat.thread_handoff_deliver(p_agent_user_id text, p_chat_id text, p_thread_root_id text, p_message_id text, p_content text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'chat', 'identity', 'public', 'pg_catalog'
AS $function$
BEGIN
    RAISE EXCEPTION 'chat.thread_handoff_deliver is retired; use emdash conversation delivery';
END;
$function$;
ALTER FUNCTION chat.thread_handoff_deliver(text,text,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.thread_handoff_deliver(text,text,text,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.thread_handoff_deliver(text,text,text,text,text) TO authenticated;

CREATE FUNCTION chat.thread_summaries(p_chat_id text)
 RETURNS TABLE(thread_root_id text, reply_count bigint, participant_count bigint, last_reply_at timestamp with time zone, last_reply_seq bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'chat', 'public', 'pg_catalog'
AS $function$
  WITH thread_msgs AS (
    -- 回复行
    SELECT m.thread_root_id AS root_id, m.sender_user_id, m.created_at, m.seq, true AS is_reply
    FROM chat.messages m
    WHERE m.chat_id = p_chat_id
      AND m.thread_root_id IS NOT NULL
      AND m.deleted_at IS NULL
      AND NOT (m.deleted_for_user_ids @> to_jsonb(ARRAY[(auth.uid())::text]))
    UNION ALL
    -- root 行:is_thread_root 的话题根(含零回复，#1243)。回复会标记它的根(20261110050000)。
    SELECT r.id AS root_id, r.sender_user_id, r.created_at, r.seq, false AS is_reply
    FROM chat.messages r
    WHERE r.chat_id = p_chat_id
      AND r.thread_root_id IS NULL
      AND r.deleted_at IS NULL
      AND NOT (r.deleted_for_user_ids @> to_jsonb(ARRAY[(auth.uid())::text]))
      AND r.is_thread_root = true
  )
  SELECT t.root_id AS thread_root_id,
         count(*) FILTER (WHERE t.is_reply) AS reply_count,
         count(DISTINCT t.sender_user_id) AS participant_count,
         COALESCE(
           max(t.created_at) FILTER (WHERE t.is_reply),
           max(t.created_at) FILTER (WHERE NOT t.is_reply)
         ) AS last_reply_at,
         COALESCE(
           max(t.seq) FILTER (WHERE t.is_reply),
           max(t.seq) FILTER (WHERE NOT t.is_reply)
         ) AS last_reply_seq
  FROM thread_msgs t
  GROUP BY t.root_id
$function$;
ALTER FUNCTION chat.thread_summaries(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.thread_summaries(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.thread_summaries(text) TO authenticated;

CREATE FUNCTION chat.touch_message(p_message_id text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_chat text; v_ev bigint; v_fresh boolean; v_pass bigint := NULLIF(current_setting('gugu.ev_pass', true), '')::bigint;
BEGIN
    SELECT m.chat_id INTO v_chat FROM chat.messages m WHERE m.id = p_message_id;
    IF v_chat IS NULL THEN RETURN NULL; END IF;
    IF v_pass IS NULL THEN
        v_pass := nextval('chat.ev_passes');
        PERFORM set_config('gugu.ev_pass', v_pass::text, true);
    ELSE
        SELECT e.ev INTO v_ev FROM chat.message_events e WHERE e.message_id = p_message_id AND e.pass = v_pass;
        IF v_ev IS NOT NULL THEN RETURN v_ev; END IF;
    END IF;
    PERFORM chat.note_ev_chat(v_chat);
    PERFORM chat.lock_noted_ev_chats();
    v_ev := chat.take_ev(v_chat);
    SELECT e.fresh INTO v_fresh FROM chat.message_events e WHERE e.message_id = p_message_id;
    INSERT INTO chat.message_events AS e (message_id, chat_id, ev, pass) VALUES (p_message_id, v_chat, v_ev, v_pass)
    ON CONFLICT (message_id) DO UPDATE SET ev = excluded.ev, pass = excluded.pass, fresh = false;
    PERFORM chat.publish_message_change(p_message_id, v_ev, COALESCE(v_fresh, false));
    RETURN v_ev;
END $function$;
ALTER FUNCTION chat.touch_message(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.touch_message(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION chat.workspace_set_metadata(p_item_id uuid, p_key text, p_value jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_metadata jsonb;
BEGIN
    IF p_key IS NULL OR btrim(p_key) = '' THEN
        RAISE EXCEPTION 'workspace metadata needs a namespace';
    END IF;
    IF p_value IS NOT NULL AND jsonb_typeof(p_value) <> 'object' THEN
        RAISE EXCEPTION 'workspace metadata namespace must be an object, or SQL NULL to remove it';
    END IF;

    -- #359: quota admission before any file row lock.
    PERFORM chat.lock_item_line(p_item_id);
    UPDATE chat.workspace_items AS w
       SET metadata = CASE WHEN p_value IS NULL THEN w.metadata - p_key
                           ELSE jsonb_set(w.metadata, ARRAY[p_key], p_value, true) END
     WHERE w.id = p_item_id
     RETURNING w.metadata INTO v_metadata;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'workspace item not found: %', p_item_id USING HINT = 'workspace_item_not_found';
    END IF;
    RETURN v_metadata;
END;
$function$;
ALTER FUNCTION chat.workspace_set_metadata(uuid,text,jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION chat.workspace_set_metadata(uuid,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION chat.workspace_set_metadata(uuid,text,jsonb) IS 'Internal atomic replacement/removal of one metadata namespace. No client grant: call only after feature-specific authorization and reference validation.';

CREATE FUNCTION identity.agent_presence_viewer_ids(p_agent_user_id text)
 RETURNS SETOF text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
    SELECT DISTINCT candidate.user_id
      FROM (
        SELECT unnest(t.presence_viewer_user_ids) AS user_id
          FROM identity.agent_lifecycle_tombstones t
         WHERE t.agent_user_id = p_agent_user_id
        UNION
        SELECT u.owner_user_id
          FROM identity.users u
         WHERE u.id = p_agent_user_id
           AND u.type = 'agent'
           AND u.owner_user_id IS NOT NULL
        UNION
        SELECT CASE WHEN f.user_a_id = p_agent_user_id THEN f.user_b_id ELSE f.user_a_id END
          FROM identity.active_friendships f
         WHERE f.user_a_id = p_agent_user_id OR f.user_b_id = p_agent_user_id
        UNION
        SELECT cm_self.user_id
          FROM chat.active_members cm_agent
          JOIN chat.active_members cm_self ON cm_self.chat_id = cm_agent.chat_id
         WHERE cm_agent.user_id = p_agent_user_id
           AND cm_self.user_id <> p_agent_user_id
      ) candidate
      JOIN identity.users viewer ON viewer.id = candidate.user_id AND viewer.type = 'human'
     WHERE candidate.user_id IS NOT NULL
$function$;
ALTER FUNCTION identity.agent_presence_viewer_ids(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION identity.agent_presence_viewer_ids(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION identity.delete_my_sticker(p_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE me text := identity.personal_sticker_owner();
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('personal-stickers:' || me, 0));
  PERFORM identity.personal_sticker_owner();
  DELETE FROM identity.personal_stickers s WHERE s.user_id = me AND s.id = p_id;
END;
$function$;
ALTER FUNCTION identity.delete_my_sticker(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION identity.delete_my_sticker(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION identity.ensure_cloud_device()
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'identity', 'public', 'pg_catalog'
AS $function$
BEGIN
    RAISE EXCEPTION 'Gugu Cloud Agent has been retired';
END;
$function$;
ALTER FUNCTION identity.ensure_cloud_device() OWNER TO postgres;
REVOKE ALL ON FUNCTION identity.ensure_cloud_device() FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION identity.list_my_stickers()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH owner AS MATERIALIZED (SELECT identity.personal_sticker_owner() AS id)
  SELECT coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'id', s.id, 'name', s.name, 'added_at', s.added_at,
      'thumbnail_b64', replace(encode(s.thumbnail, 'base64'), chr(10), ''),
      'thumbnail_type', s.thumbnail_type
    ) ORDER BY s.added_at DESC, s.id DESC)
    FROM (
      SELECT id, name, added_at, thumbnail, thumbnail_type
      FROM identity.personal_stickers
      WHERE user_id = owner.id ORDER BY added_at DESC, id DESC LIMIT 24
    ) s
  ), '[]'::jsonb) FROM owner;
$function$;
ALTER FUNCTION identity.list_my_stickers() OWNER TO postgres;
REVOKE ALL ON FUNCTION identity.list_my_stickers() FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION identity.save_my_sticker(p_id uuid, p_name text, p_picture_b64 text, p_picture_type text, p_thumbnail_b64 text, p_thumbnail_type text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  me text := identity.personal_sticker_owner();
  label text := btrim(p_name);
  full_picture bytea;
  thumb bytea;
  existing identity.personal_stickers%ROWTYPE;
BEGIN
  IF p_id IS NULL OR label IS NULL OR char_length(label) NOT BETWEEN 1 AND 64 OR label ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'personal_sticker_invalid_name' USING ERRCODE = '22023';
  END IF;
  full_picture := identity.personal_sticker_decode(p_picture_b64, p_picture_type, 262144, 512);
  thumb := identity.personal_sticker_decode(p_thumbnail_b64, p_thumbnail_type, 12288, 96);
  PERFORM pg_advisory_xact_lock(hashtextextended('personal-stickers:' || me, 0));
  PERFORM identity.personal_sticker_owner();
  SELECT * INTO existing FROM identity.personal_stickers s WHERE s.user_id = me AND s.id = p_id;
  IF FOUND THEN
    IF existing.name = label AND existing.picture = full_picture AND existing.picture_type = p_picture_type
        AND existing.thumbnail = thumb AND existing.thumbnail_type = p_thumbnail_type THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'personal_sticker_id_conflict' USING ERRCODE = '23505';
  END IF;
  IF (SELECT count(*) FROM identity.personal_stickers s WHERE s.user_id = me) >= 24 THEN
    RAISE EXCEPTION 'sticker_shelf_full' USING ERRCODE = '23514';
  END IF;
  INSERT INTO identity.personal_stickers(user_id, id, name, picture, picture_type, thumbnail, thumbnail_type)
  VALUES (me, p_id, label, full_picture, p_picture_type, thumb, p_thumbnail_type);
END;
$function$;
ALTER FUNCTION identity.save_my_sticker(uuid,text,text,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION identity.save_my_sticker(uuid,text,text,text,text,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION identity.upsert_agent_session(p_agent_user_id text, p_provider_session_id text, p_runtime_kind text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'identity', 'public', 'pg_catalog'
AS $function$
DECLARE
  v_device_id TEXT;
BEGIN
  IF p_agent_user_id IS NULL OR p_provider_session_id IS NULL THEN
    RAISE EXCEPTION 'upsert_agent_session requires agent_user_id and provider_session_id';
  END IF;
  -- owner-only: the caller must own the agent (auth.uid() = agent's owner_user_id).
  IF NOT identity.can_write_agent_runtime_state(p_agent_user_id) THEN
    RAISE EXCEPTION 'not allowed to write agent session for %', p_agent_user_id;
  END IF;
  SELECT u.device_id INTO v_device_id
  FROM identity.users u
  WHERE u.id = p_agent_user_id AND u.type = 'agent';

  INSERT INTO identity.agent_sessions (agent_user_id, provider_session_id, device_id, runtime_kind, last_bound_at)
  VALUES (p_agent_user_id, p_provider_session_id, v_device_id, p_runtime_kind, now())
  ON CONFLICT (agent_user_id) DO UPDATE SET
    provider_session_id = EXCLUDED.provider_session_id,
    device_id           = EXCLUDED.device_id,
    runtime_kind        = EXCLUDED.runtime_kind,
    last_bound_at       = now();
END;
$function$;
ALTER FUNCTION identity.upsert_agent_session(text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION identity.upsert_agent_session(text,text,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE INDEX idx_message_deliveries_message ON chat.message_deliveries USING btree (message_id) WHERE (status = 'delivered'::text);
CREATE INDEX account_revisions_push_presence_idx ON chat.account_revisions USING btree (user_id, ((resource_key ->> 'agent_user_id'::text)), revision) WHERE (event = 'presence_changed'::text);

DO $edit$
DECLARE
    fn constant regprocedure := 'identity.erase_account_references(text[])';
    def text;
    acl aclitem[];
    permission record;
    old_text constant text := E'    DELETE FROM chat.message_agent_delivery_blocks WHERE agent_user_id=ANY(p_ids);\n';
    new_text constant text := E'    DELETE FROM chat.presence_wake_throttles WHERE viewer_user_id=ANY(p_ids);\n'
        || E'    DELETE FROM chat.message_agent_delivery_blocks WHERE agent_user_id=ANY(p_ids);\n';
BEGIN
    SELECT pg_get_functiondef(p.oid), coalesce(p.proacl, acldefault('f', p.proowner))
      INTO STRICT def, acl FROM pg_proc p WHERE p.oid = fn;
    IF length(def) - length(replace(def, old_text, '')) <> length(old_text) THEN
        RAISE EXCEPTION 'Unexpected erasure source in %', fn;
    END IF;
    EXECUTE replace(def, old_text, new_text);
    -- Replacing a function revokes these callers' EXECUTE grants. Restore only the grants it had.
    FOR permission IN SELECT grantee, bool_or(is_grantable) AS grantable
      FROM aclexplode(acl) WHERE privilege_type = 'EXECUTE'
        AND grantee IN (0, 'anon'::regrole::oid, 'authenticated'::regrole::oid) GROUP BY grantee LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s%s', fn,
            CASE WHEN permission.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(permission.grantee)) END,
            CASE WHEN permission.grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;
END $edit$;

-- A policy statement locks every sign-in table: it goes last, and the first one polls instead of queueing.
DO $lock$
DECLARE
    give_up constant timestamptz := clock_timestamp() + interval '10 seconds';
BEGIN
    SET LOCAL lock_timeout = '40ms';
    LOOP
        BEGIN
            CREATE POLICY catch_up_summaries_delete_own ON chat.catch_up_summaries FOR DELETE TO authenticated USING ((owner_user_id = ( SELECT (auth.uid())::text AS uid)));
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF clock_timestamp() >= give_up THEN RAISE; END IF;
        END;
        PERFORM pg_sleep(0.03);
    END LOOP;
END $lock$;
CREATE POLICY catch_up_summaries_select_own ON chat.catch_up_summaries FOR SELECT TO authenticated USING ((owner_user_id = ( SELECT (auth.uid())::text AS uid)));
CREATE POLICY preset_teams_select ON public.preset_teams FOR SELECT TO authenticated, anon USING (true);

DELETE FROM gugu_install.releases WHERE version = '20261226185000_drop_uncalled_objects';
NOTIFY pgrst, 'reload schema';
COMMIT;
