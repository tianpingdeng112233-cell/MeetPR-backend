-- Only the isolated server created by test.sh accepts these fixtures.
SELECT current_user = 'local085' AND current_database() = 'postgres'
       AND current_setting('listen_addresses') = '' AS isolated \gset
\if :isolated
\else
  \quit
\endif
SET TIME ZONE 'UTC';
-- Stable local UUIDs allow real FK and unique constraints throughout.
CREATE FUNCTION pg_temp.key(n int) RETURNS uuid LANGUAGE sql AS $$
  SELECT ('00000000-0000-4000-a000-' || lpad(n::text,12,'0'))::uuid
$$;
INSERT INTO users(id,phone,password_hash,role,is_test,timezone)
SELECT pg_temp.key(n), 'fixture' || n, 'synthetic', CASE WHEN n=1 THEN 'coach' ELSE 'coached_student' END,
       n=4,'Asia/Shanghai' FROM generate_series(1,4) n;
INSERT INTO bind_requests(id,coach_id,student_id,status,submitted_at,responded_at,expired_at)
SELECT pg_temp.key(n+10), pg_temp.key(1), pg_temp.key(n),'accepted','2025-12-01',
       '2025-12-01 10:00Z'::timestamptz + n * interval '1 hour','2025-12-10'
FROM generate_series(2,4) n;
INSERT INTO exercises(id,name,exercise_type,main_lift_family,muscle_groups,equipment)
VALUES(pg_temp.key(20),'fixture squat','main_lift','squat',ARRAY['quad'],ARRAY['barbell']);
INSERT INTO plans(id,coach_id,trainee_id,name,start_date,end_date,plan_weeks,source,status,published_at)
SELECT pg_temp.key(30+n), pg_temp.key(1), pg_temp.key(2), 'fixture',
       '2025-12-01'::date + n*7, '2025-12-07'::date + n*7, 1,'coach','published',
       '2025-12-02'::timestamptz + n*interval '7 days'
FROM generate_series(0,1) n;
INSERT INTO plan_days(id,plan_id,week_number,day_of_week)
SELECT pg_temp.key(40+n), pg_temp.key(30+n/2), 1, 3+2*(n%2) FROM generate_series(0,2) n;
INSERT INTO plan_exercises(id,plan_day_id,exercise_id)
SELECT pg_temp.key(50+n), pg_temp.key(40+n), pg_temp.key(20) FROM generate_series(0,2) n;
INSERT INTO plan_sets(plan_exercise_id,set_number,target_reps,intensity_mode,target_value,set_type)
SELECT id,n*2,5,'weight',100,'working' FROM plan_exercises CROSS JOIN generate_series(1,8) n
WHERE exercise_id=pg_temp.key(20);
INSERT INTO set_logs(id,student_id,plan_exercise_id,exercise_id,set_index,reps,completed,failed,assumed,
                     filled_by,is_warmup,logged_date,logged_at)
SELECT pg_temp.key(100+n),pg_temp.key(2),pg_temp.key(50+n/10),pg_temp.key(20),n%10,5,
       n<>1,n=1,n=0,CASE WHEN n=0 THEN 'hold' END,n=2,dt::date,dt
FROM (SELECT n,'2025-12-03 06:00Z'::timestamptz + (n/10)*interval '4 days' + n*interval '1 minute' dt
      FROM unnest(ARRAY[0,1,2,3,4,5,6,7,8,10,20]) n) f;
INSERT INTO vip_orders(out_trade_no,coach_user_id,kind,tier,list_cents,credit_cents,discount_cents,
                       payable_cents,channel,provider,status,expires_at,paid_at,refunded_at)
SELECT 'fixture-'||n,pg_temp.key(1),'open','starter',100,0,0,100,'wechat',
       CASE WHEN n=3 THEN 'stub' ELSE 'live' END,CASE WHEN n=1 THEN 'refunded' ELSE 'paid' END,
       '2025-12-04','2025-12-03',CASE WHEN n=1 THEN '2025-12-05'::timestamptz END
FROM generate_series(1,3) n;

CREATE FUNCTION pg_temp.act(who int, at_time timestamptz, action_name text, attributes jsonb,
                            client text DEFAULT 'ios', version text DEFAULT '50') RETURNS void
LANGUAGE sql AS $$
  INSERT INTO events(event_id,anon_id,user_id,role,session_id,seq,name,props,schema_version,
                     app_version,build,platform,ts_client,ts_server)
  VALUES(gen_random_uuid(),pg_temp.key(9000),pg_temp.key(who),
         CASE WHEN who=1 THEN 'coach' ELSE 'coached_student' END,pg_temp.key(9001),1,
         CASE WHEN who=1 THEN 'coach_action' ELSE 'student_action' END,
         jsonb_build_object('action',action_name)||attributes,2,'1.0',version,client,at_time,
         greatest(at_time, '2025-12-10'::timestamptz))
$$;
INSERT INTO attachments(id,owner_id,kind,oss_key,content_type,size_bytes,status,set_log_id,
                        source_plan_id,source_coach_id,created_at,updated_at,coach_viewed_at)
SELECT pg_temp.key(200+n),pg_temp.key(2),'set_video','fixture-'||n,'video/mp4',1,'ready',
       pg_temp.key(100+slot),pg_temp.key(30),pg_temp.key(1),'2025-12-03 06:10Z',
       '2025-12-03 06:00Z'::timestamptz + duration*interval '1 minute',
       CASE WHEN n=1 THEN '2025-12-03 07:30Z'::timestamptz END
FROM (VALUES(1,1,60),(2,3,1440),(3,4,30),(7,5,30),(8,6,30)) v(n,slot,duration);
SELECT pg_temp.act(2,'2025-12-03 06:00Z','delivery',
       jsonb_build_object('stage','confirm','send_id',pg_temp.key(300+n),'plan_exercise_id',pg_temp.key(50),
                          'set_index',CASE n WHEN 1 THEN 1 WHEN 2 THEN 3 WHEN 3 THEN 4 WHEN 7 THEN 5 ELSE 6 END))
FROM unnest(ARRAY[1,1,2,3,4,5,6,7,8]) n;
SELECT pg_temp.act(2,'2025-12-14 23:45Z','delivery',jsonb_build_object('stage','confirm','send_id',pg_temp.key(309)));
SELECT pg_temp.act(2,updated_at+interval '1 minute','delivery',
       jsonb_build_object('stage','linked','send_id',pg_temp.key(300+n),'attachment_id',id,
                          'set_log_id',CASE WHEN n=8 THEN pg_temp.key(107) ELSE set_log_id END))
FROM unnest(ARRAY[1,2,3,7,8]) n JOIN attachments ON id=pg_temp.key(200+n);
SELECT pg_temp.act(2,'2025-12-03 06:00Z'::timestamptz + mins * interval '1 minute','delivery',
       jsonb_build_object('stage',stage,'send_id',pg_temp.key(300+n)))
FROM (VALUES(3,'retry',10),(4,'removed',5),(5,'replaced',10),(7,'retry',45)) v(n,stage,mins);
-- A linked receipt cannot prove which set was selected at confirmation.
SELECT pg_temp.act(2,'2025-12-03 06:00Z','delivery',
   jsonb_build_object('stage','confirm','send_id',pg_temp.key(310+n)) ||
   CASE WHEN n=0 THEN '{}'::jsonb WHEN n=1 THEN jsonb_build_object('plan_exercise_id',pg_temp.key(50))
   ELSE jsonb_build_object('plan_exercise_id',pg_temp.key(50),'set_index',4) END,'ios','51')
FROM generate_series(0,2) n;
SELECT pg_temp.act(2,'2025-12-03 07:01Z','delivery',
   jsonb_build_object('stage','linked','send_id',pg_temp.key(310+n),'attachment_id',pg_temp.key(201),
                     'set_log_id',pg_temp.key(101)),'ios','51')
FROM generate_series(0,2) n;
-- Same send key under a different account must not change automatic delivery.
SELECT pg_temp.act(3,'2025-12-03 06:10Z','delivery',jsonb_build_object('stage','retry','send_id',pg_temp.key(301)));
UPDATE attachments SET ready_at=updated_at,updated_at='2025-12-12' WHERE owner_id=pg_temp.key(2);
INSERT INTO feedback(id,coach_id,student_id,video_id,text,posted_at)
VALUES (pg_temp.key(400),pg_temp.key(1),pg_temp.key(2),pg_temp.key(201),'DO_NOT_EXPORT','2025-12-03 08:00Z');
INSERT INTO video_markers(id,coach_id,video_id,time_ms,created_at)
SELECT pg_temp.key(n),pg_temp.key(1),pg_temp.key(201),n,'2025-12-03 09:00Z'
FROM generate_series(401,402) n;
SELECT pg_temp.act(2,dt::timestamptz,'feedback',
   jsonb_build_object('stage',stage,'kind',CASE WHEN n=400 THEN 'text' ELSE 'marker' END,
                      'entry','coach','open_id',pg_temp.key(o),
                      CASE WHEN n=400 THEN 'feedback_id' ELSE 'marker_id' END,pg_temp.key(n)))
FROM (VALUES
 (400,410,'visible_2s','2025-12-03 10:00Z'),
 (400,411,'opened','2025-12-03 11:00Z'),
 (400,412,'opened','2025-12-06 19:59Z'),
 (400,413,'opened','2025-12-06 20:00Z'),
 (400,413,'opened','2025-12-07 01:00Z'),
 (401,414,'marker','2025-12-07 01:00Z'),
 (401,414,'marker','2025-12-07 01:05Z'),
 (402,414,'marker','2025-12-07 02:00Z'),
 (402,415,'marker','2025-12-07 05:05Z')) v(n,o,stage,dt);
SELECT pg_temp.act(2,dt::timestamptz,'set_result',jsonb_build_object('plan_exercise_id',pg_temp.key(n),
  'method','single','outcome','completed','offset_min',480))
FROM (VALUES(50,'2025-12-03 06:01Z'),(51,'2025-12-07 06:10Z'),(52,'2025-12-11 06:20Z')) v(n,dt);
SELECT pg_temp.act(2,'2025-12-07 05:00Z','camera',jsonb_build_object('plan_exercise_id',pg_temp.key(51),
    'stage','start','lens','back','offset_min',480));

INSERT INTO conversations(id,coach_id,student_id) VALUES(pg_temp.key(500),pg_temp.key(1),pg_temp.key(2));
INSERT INTO messages(id,conversation_id,seq,sender_id,kind,body,client_id,set_ref,video_id,created_at)
SELECT pg_temp.key(500+n),pg_temp.key(500),n,pg_temp.key(sender),'text','DO_NOT_EXPORT',pg_temp.key(520+n)::text,
       CASE WHEN slot IS NOT NULL THEN jsonb_build_object('source','logged','set_log_id',pg_temp.key(slot)) END,
       CASE WHEN n=1 THEN pg_temp.key(201) END,dt::timestamptz
FROM (VALUES(1,2,101,'2025-12-03 07:10Z'),(2,1,103,'2025-12-03 07:30Z'),
            (3,2,110,'2025-12-07 08:30Z'),(4,1,NULL,'2025-12-07 08:32Z')) m(n,sender,slot,dt);
SELECT pg_temp.act(2,dt::timestamptz,'message',jsonb_build_object('kind','share','stage','accepted',
       'visit_id',pg_temp.key(540+n),'plan_day_id',pg_temp.key(40+day_n),
       CASE WHEN n=1 THEN 'message_id' ELSE 'client_id' END,pg_temp.key(k)))
FROM (VALUES(1,0,501,'2025-12-03 07:10Z'),(3,1,523,'2025-12-07 08:30Z')) v(n,day_n,k,dt);
SELECT pg_temp.act(2,'2025-12-03 07:02Z','message',jsonb_build_object('kind','share','stage',stage,
       'visit_id',pg_temp.key(n)) || CASE WHEN stage='coverage' THEN jsonb_build_object('coverage',coverage)
                                        ELSE '{}' END)
FROM (VALUES(541,'all'),(542,'partial'),(544,'none'),(545,'load_failed'),(546,'no_records')) visits(n,coverage)
CROSS JOIN unnest(ARRAY['open','coverage','exit']) stage;
SELECT pg_temp.act(2,'2025-12-03 06:00Z'::timestamptz + n*interval '1 second','field_edit',
 jsonb_build_object('set_id',pg_temp.key(610),'field','weight','source','inherited','count',n,
                    'direction',CASE WHEN n=2 THEN 'same' ELSE 'up' END,'is_reverted',n=2))
FROM generate_series(1,3)n;
SELECT pg_temp.act(2,'2025-12-03 06:10Z','completion','{"method":"partial_all","affected":5}');
SELECT pg_temp.act(2,at_time::timestamptz,'timer',
 jsonb_build_object('stage',stage,'kind','main','plan_day_id',pg_temp.key(n),'preset_sec',210,'start_sec',240))
FROM (VALUES(40,'2025-12-03 06:00Z'),(41,'2025-12-07 06:00Z')) t(n,at_time)
CROSS JOIN unnest(ARRAY['start','add']) stage;
SELECT pg_temp.act(2,dt::timestamptz,'camera',jsonb_build_object('stage',stage,'lens','front',
  'operation_id',pg_temp.key(o),'plan_day_id',pg_temp.key(40),'set_id',pg_temp.key(n)))
FROM (VALUES(610,621),(610,622),(611,623)) s(n,o)
CROSS JOIN (VALUES('flip','2025-12-03 06:00Z'),('start','2025-12-03 06:01Z')) t(stage,dt);
SELECT pg_temp.act(2,'2025-12-03 06:01Z','album',jsonb_build_object('stage',stage)) FROM unnest(ARRAY['saved','failed']) stage;
INSERT INTO site_daily_counts(day,build,name,total) VALUES
 ('2025-12-02','cn-003','visit',6),('2025-12-02','cn-003','trial',2);
SELECT pg_temp.act(1,dt::timestamptz,action,
   jsonb_strip_nulls(jsonb_build_object('stage',stage,'operation_id',pg_temp.key(o),
       'source',source,'active_ms',ms,'plan_id',pg_temp.key(30),'student_id',pg_temp.key(2))),'web','7')
FROM (VALUES
 ('2025-12-01 15:00Z','plan_start','click','excel',650,NULL),
 ('2025-12-01 15:30Z','progress','shown',NULL,651,NULL),
 ('2025-12-01 16:00Z','modify','success','excel',650,NULL),
 ('2025-12-01 16:30Z','publish','blocked','excel',650,NULL),
 ('2025-12-02 00:01Z','publish','success','excel',650,60000),
 ('2025-12-02 01:00Z','plan_start','click','blank',652,NULL),
 ('2025-12-02 01:10Z','abandon','exit','blank',652,NULL),
 ('2025-12-03 07:00Z','video','click',NULL,653,NULL),
 ('2025-12-03 07:00:01Z','video','first_frame',NULL,653,1000),
 ('2025-12-03 07:01Z','video','first_frame',NULL,654,2000)
) v(dt,action,stage,source,o,ms);

-- An annotation is visible only when its source is still a visible image message.
INSERT INTO attachments(id,owner_id,kind,oss_key,content_type,size_bytes,status)
VALUES(pg_temp.key(700),pg_temp.key(1),'chat_image','fixture-image','image/png',1,'ready');
INSERT INTO messages(conversation_id,seq,sender_id,kind,attachment_id,client_id,created_at)
VALUES(pg_temp.key(500),5,pg_temp.key(1),'image',pg_temp.key(700),'fixture-image','2025-12-08');
INSERT INTO video_markers(id,coach_id,video_id,attachment_id,time_ms,created_at)
VALUES(pg_temp.key(701),pg_temp.key(1),pg_temp.key(201),pg_temp.key(700),400,'2025-12-08 00:01Z');
SELECT pg_temp.act(2,dt::timestamptz,'feedback',jsonb_build_object(
  'kind','annotation','entry','replay','stage',stage,'marker_id',pg_temp.key(701),'open_id',pg_temp.key(o)))
FROM (VALUES('marker',710,'2025-12-08 01:00Z'),('displayed',710,'2025-12-08 01:01Z'),
 ('displayed',711,'2025-12-08 01:02Z'),('marker',712,'2025-12-08 02:00Z'),('display_failed',712,'2025-12-08 02:01Z'),
 ('marker',713,'2025-12-08 03:00Z'),('displayed',713,'2025-12-08 03:01Z')) m(stage,o,dt);
INSERT INTO messages(id,conversation_id,seq,sender_id,kind,body,client_id,exercise_ref,created_at)
VALUES(pg_temp.key(720),pg_temp.key(500),6,pg_temp.key(2),'text','DO_NOT_EXPORT','fixture-note',
       jsonb_build_object('plan_exercise_id',pg_temp.key(52)),'2025-12-11 09:00Z');
SELECT pg_temp.act(2,'2025-12-11 09:00Z','message',jsonb_build_object('kind','note','stage','accepted',
 'message_id',pg_temp.key(720),'plan_day_id',pg_temp.key(42),'phase','after'));
SELECT pg_temp.act(2,'2025-12-14 23:59Z','delivery',jsonb_build_object('stage','confirm','send_id',
 pg_temp.key(750),'plan_exercise_id',pg_temp.key(52)),'android','25');

-- Limit the report role to exactly the columns needed. Sensitive business
-- content isn't readable even if a query is edited to select it by mistake.
CREATE ROLE report085 LOGIN;
ALTER ROLE report085 SET default_transaction_read_only=on;
GRANT SELECT(id,is_test) ON users TO report085;
GRANT SELECT(id,student_id,coach_id,responded_at,ended_at,status) ON bind_requests TO report085;
GRANT SELECT(id,coach_id,trainee_id,published_at,start_date,end_date) ON plans TO report085;
GRANT SELECT(id,plan_id) ON plan_days TO report085;
GRANT SELECT(id,plan_day_id,exercise_id) ON plan_exercises TO report085;
GRANT SELECT(plan_exercise_id,set_type,set_number) ON plan_sets TO report085;
GRANT SELECT(id,canonical_exercise_id,main_lift_family) ON exercises TO report085;
GRANT SELECT(id,student_id,plan_day_id,plan_exercise_id,exercise_id,set_index,logged_at,logged_date,
  completed,failed,assumed,filled_by,is_warmup,adhoc) ON set_logs TO report085;
GRANT SELECT(student_id,plan_day_id,completed_at,source) ON plan_day_completions TO report085;
GRANT SELECT(coach_user_id,provider,paid_at,status,refunded_at,needs_refund) ON vip_orders TO report085;
GRANT SELECT(id,owner_id,status,kind,set_log_id,is_unlinked_explicit,source_coach_id,
  source_plan_id,coach_viewed_at,ready_at) ON attachments TO report085;
GRANT SELECT(id,coach_id,student_id,video_id,plan_exercise_id,posted_at,removed_at) ON feedback TO report085;
GRANT SELECT(id,coach_id,video_id,created_at,attachment_id) ON video_markers TO report085;
GRANT SELECT(id,coach_id,student_id) ON conversations TO report085;
GRANT SELECT(id,sender_id,conversation_id,seq,client_id,created_at,removed_at,
  attachment_id,set_ref,exercise_ref,video_id) ON messages TO report085;
GRANT SELECT(event_id,user_id,role,name,schema_version,props,platform,
  ts_client,ts_server,app_version,build) ON events TO report085;
GRANT SELECT ON site_daily_counts TO report085;
INSERT INTO set_logs(id,student_id,plan_exercise_id,exercise_id,set_index,reps,completed,failed,assumed,filled_by,is_warmup,logged_date,logged_at)
VALUES(pg_temp.key(818),pg_temp.key(2),pg_temp.key(51),pg_temp.key(20),3,5,true,false,true,'silent',false,'2025-12-07','2025-12-07 06:11Z');
SELECT pg_temp.act(2,'2025-12-03 06:01Z','field_edit',jsonb_build_object('set_id',pg_temp.key(611),'field','reps','source','coach','count',1,'direction','up','operation_id',pg_temp.key(690)));
SELECT pg_temp.act(2,'2025-12-03 06:01Z','fill',jsonb_build_object('operation_id',pg_temp.key(690),'field','reps','direction','up','affected',1));
INSERT INTO exercises(id,name,exercise_type,main_lift_family,muscle_groups,equipment)
VALUES(pg_temp.key(21),'fixture bench','main_lift','bench',ARRAY['chest'],ARRAY['barbell']);
INSERT INTO plan_exercises(id,plan_day_id,exercise_id,sort_order)
VALUES(pg_temp.key(53),pg_temp.key(42),pg_temp.key(21),1);
-- Unmarked set video is available for feedback, but it is not proof of a real training day.
INSERT INTO set_logs(id,student_id,plan_exercise_id,exercise_id,set_index,reps,completed,failed,assumed,filled_by,is_warmup,logged_date,logged_at)
VALUES(pg_temp.key(820),pg_temp.key(2),pg_temp.key(53),pg_temp.key(21),4,5,false,false,false,NULL,false,'2025-12-11','2025-12-11 06:10Z');
INSERT INTO attachments(id,owner_id,kind,oss_key,content_type,size_bytes,status,set_log_id,source_plan_id,source_coach_id,created_at,updated_at,ready_at)
VALUES(pg_temp.key(821),pg_temp.key(2),'set_video','unmarked','video/mp4',1,'ready',pg_temp.key(820),pg_temp.key(31),pg_temp.key(1),'2025-12-11 06:10Z','2025-12-11 06:12Z','2025-12-11 06:12Z');
INSERT INTO feedback(id,coach_id,student_id,video_id,text,posted_at)
VALUES(pg_temp.key(822),pg_temp.key(1),pg_temp.key(2),pg_temp.key(821),'DO_NOT_EXPORT','2025-12-11 07:20Z');
SELECT pg_temp.act(2,'2025-12-11 08:00Z','feedback',jsonb_build_object('stage','opened','kind','text','entry','coach','open_id',pg_temp.key(823),'feedback_id',pg_temp.key(822)),'android','27');
SELECT pg_temp.act(1,'2025-12-01 16:00Z'::timestamptz+n*interval '1 second','modify',
  jsonb_build_object('stage','success','source','excel','operation_id',pg_temp.key(650),'unmatched',1,'incomplete',2,'changes',1),'web','7')
FROM generate_series(1,10)n;

-- An exercise the student added to a plan day need not have a log ID at confirmation.
INSERT INTO set_logs(id,student_id,plan_day_id,exercise_id,set_index,reps,completed,failed,assumed,adhoc,is_warmup,logged_date,logged_at)
VALUES(pg_temp.key(830),pg_temp.key(2),pg_temp.key(42),pg_temp.key(20),5,5,true,false,false,true,false,'2025-12-11','2025-12-11 07:10Z');
INSERT INTO attachments(id,owner_id,kind,oss_key,content_type,size_bytes,status,set_log_id,source_plan_id,source_coach_id,created_at,updated_at,ready_at)
VALUES(pg_temp.key(831),pg_temp.key(2),'set_video','added','video/mp4',1,'ready',pg_temp.key(830),pg_temp.key(31),pg_temp.key(1),'2025-12-11 07:10Z','2025-12-11 07:12Z','2025-12-11 07:12Z');
SELECT pg_temp.act(2,'2025-12-11 07:10Z','delivery',jsonb_build_object('stage','confirm','send_id',pg_temp.key(n+832),
  'plan_day_id',pg_temp.key(42),'exercise_id',pg_temp.key(20+n),'set_index',5),'android','28') FROM generate_series(0,1)n;
SELECT pg_temp.act(2,'2025-12-11 07:12Z','delivery',jsonb_build_object('stage','linked','send_id',pg_temp.key(n+832),
  'set_log_id',pg_temp.key(830),'attachment_id',pg_temp.key(831)),'android','28') FROM generate_series(0,1)n;
INSERT INTO messages(id,conversation_id,seq,sender_id,kind,body,client_id,exercise_ref,created_at)
VALUES(pg_temp.key(840),pg_temp.key(500),7,pg_temp.key(2),'text','DO_NOT_EXPORT','fixture-added-note',
       jsonb_build_object('exercise_id',pg_temp.key(20),'plan_exercise_id',NULL),'2025-12-11 10:00Z');
SELECT pg_temp.act(2,'2025-12-11 10:00Z','message',jsonb_build_object('kind','note','stage','accepted',
 'message_id',pg_temp.key(840),'plan_day_id',pg_temp.key(42),'phase','during'));
