(function () {
  "use strict";

  const STORAGE_KEY = "NOVASTARS_REVIEW_APP_DB_V12";
  const SESSION_KEY = "NOVASTARS_CURRENT_USER_V12";
  const BTV_VIEWER_STORAGE_KEY = "NOVASTARS_BTV_VIEWER_PROFILE_V1";
  const BTV_TAB_SESSION_KEY = "NOVASTARS_BTV_TAB_SESSION_V1";
  const BTV_SESSION_IDLE_RESET_MS = 30 * 60 * 1000;
  const BTV_PRESENCE_PREFIX = "btv_presence__";
  const ROW_PRESENCE_PREFIX = "presence__";
  const ROW_ACTIVITY_ID = "activity_log";
  const BUG_ROW_PREFIX = "bug__";
  const BTV_HEARTBEAT_INTERVAL_MS = 15000;
  const BTV_ONLINE_TTL_MS = 120000;
  const USER_HEARTBEAT_INTERVAL_MS = 30000;
  const USER_ONLINE_TTL_MS = 180000;
  const MAX_ACTIVITY_LOG_ITEMS = 200;
  const NEON_AUTH_URL = "https://ep-cold-sound-bimcjasi.neonauth.c-5.ap-southeast-1.aws.neon.tech/neondb/auth";
  const NEON_DATA_API_URL = "https://ep-cold-sound-bimcjasi.apirest.c-5.ap-southeast-1.aws.neon.tech/neondb/rest/v1";
  const CLOUD_TABLE = "novastars_app_state";
  let neonAnonToken = null;
  let neonTokenExpMs = 0;
  let neonTokenPromise = null;

  async function getNeonBearerToken(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && neonAnonToken && now < (neonTokenExpMs - 60000)) {
      return neonAnonToken;
    }
    if (neonTokenPromise && !forceRefresh) return neonTokenPromise;
    neonTokenPromise = (async () => {
      try {
        const res = await fetch(`${NEON_AUTH_URL}/token/anonymous`, { cache: "no-store" });
        if (!res.ok) return null;
        const data = await res.json();
        if (data && data.token) {
          neonAnonToken = data.token;
          neonTokenExpMs = data.expires_at ? (Number(data.expires_at) * 1000) : (Date.now() + 14 * 60 * 1000);
          return neonAnonToken;
        }
      } catch (e) {}
      return null;
    })();
    try {
      return await neonTokenPromise;
    } finally {
      neonTokenPromise = null;
    }
  }

  async function neonFetch(pathAndQuery, options = {}, retryOn401 = true) {
    const tok = await getNeonBearerToken(false);
    if (!tok) return null;
    const headers = Object.assign({}, options.headers || {}, {
      "Authorization": `Bearer ${tok}`
    });
    const res = await fetch(`${NEON_DATA_API_URL}/${pathAndQuery}`, Object.assign({}, options, { headers }));
    if (res.status === 401 && retryOn401) {
      const freshTok = await getNeonBearerToken(true);
      if (!freshTok) return res;
      const retryHeaders = Object.assign({}, options.headers || {}, {
        "Authorization": `Bearer ${freshTok}`
      });
      return fetch(`${NEON_DATA_API_URL}/${pathAndQuery}`, Object.assign({}, options, { headers: retryHeaders }));
    }
    return res;
  }

  const CRITERIA_META = [
    {
      key: "ung_y",
      title: "1. Điểm ưng ý",
      placeholder: "Gõ 1 ý ưng ý tại đây..."
    },
    {
      key: "chua_hieu",
      title: "2. Điểm cần làm rõ",
      placeholder: "Gõ 1 điểm chưa rõ tại đây..."
    },
    {
      key: "cai_tien",
      title: "3. Đề xuất cải tiến",
      placeholder: "Gõ 1 đề xuất cải tiến tại đây..."
    },
    {
      key: "kho_khan",
      title: "4. Khó khăn khi dạy",
      placeholder: "Gõ 1 lưu ý về thời lượng / thao tác HS tại đây..."
    }
  ];

  const UNIFIED_OWNER_TEACHER = { id: "gv-mai", name: "Phạm Mỹ Linh" };

  function hasAdminPrivilege(user = currentUser) {
    return Boolean(user && (user.role === "admin" || user.id === UNIFIED_OWNER_TEACHER.id));
  }

  function getReviewActor(user = currentUser) {
    if (!user) return null;
    if (user.role === "admin" || user.id === UNIFIED_OWNER_TEACHER.id) {
      const maiObj = (db && Array.isArray(db.teachers))
        ? db.teachers.find(t => t.id === UNIFIED_OWNER_TEACHER.id)
        : null;
      return {
        id: UNIFIED_OWNER_TEACHER.id,
        name: maiObj ? maiObj.name : UNIFIED_OWNER_TEACHER.name,
        role: "teacher"
      };
    }
    return { id: user.id, name: user.name, role: user.role };
  }

  function getLessonRound(l) {
    if (!l) return 1;
    if (Number(l.round) === 2) return 2;
    if (String(l.id || "").endsWith("-v2") || /\(v2\)/i.test(String(l.code || ""))) return 2;
    return 1;
  }

  let db = loadInitialDb();
  let activeRound = localStorage.getItem("novastars_active_round") === "1" ? 1 : 2;
  let isAdminView = false;
  let isAdminPreviewingBtv = false;
  let currentUser = loadInitialUser();
  const initialRoundLessons = (db.lessons || []).filter(l => getLessonRound(l) === activeRound);
  let currentLessonId = (initialRoundLessons[0] || db.lessons[0] || {}).id || "";
  let activeCritKey = "ung_y";
  let activePointIdxByCrit = { ung_y: 0, chua_hieu: 0, cai_tien: 0, kho_khan: 0 };
  let sidebarSearchQuery = "";
  let activeAdminTab = "matrix";
  let activeDossierTeacherId = null;
  let activeDossierLessonId = null;
  let adminSelectedLessonId = null;
  let adminComparisonViewMode = "teacher";
  let isRawRefDrawerOpen = false;
  let isSidebarCollapsed = localStorage.getItem("novastars_sidebar_collapsed") === "true";
  let activeBtvSheetIdx = 0;
  let btvSubTabMode = "report"; // "report" | "compare"
  let versionCompareFilter = "ALL"; // "ALL" | "OPEN_ONLY"
  let adminSynthesisSheetIdx = 0;
  let btvPresenceRecords = [];
  let btvHeartbeatTimer = null;
  let isBtvVisitCountedThisLoad = false;
  let isBtvSessionEnterLogged = false;
  let isBtvPresenceExpanded = false;
  let userHeartbeatTimer = null;
  let lastPresenceSentAt = 0;
  let lastPresenceSentText = "";
  let activityRoleFilter = "ALL";
  let btvSessionActionFilter = "ALL"; // "ALL" | "downloaded" | "view_only"
  let isActivityDetailLogExpanded = false;
  let lastEditActivityAtByLesson = {};
  let activitySyncPromise = Promise.resolve();

  // SMART SLIDE FLOW STATE (v15 OPT-IN UPDATE)
  let currentViewMode = localStorage.getItem("novastars_ui_view_mode") || "classic";
  let activeSlideNumber = 1;
  let stagedSmartImages = [];
  let userSelectedCategoryOverride = null;
  let smartFeedFilter = "current"; // "current" | "all"

  // SMART SEMANTIC CLASSIFIER (AI / HEURISTIC NATURAL LANGUAGE RULE ENGINE)
  // Learned from 365+ teacher-approved review entries across rounds 1 & 2
  function extractLeadingSlideNumber(rawText, maxSlides) {
    if (!rawText) return "";
    const m = String(rawText).match(/^\s*(?:\[\s*(?:slide|sl)\s*(\d+)\s*\][\s:\-–.]*|(?:slide|sl)\s*(\d+)\s*[:\-–.])/i);
    if (!m) return "";
    const n = Number(m[1] || m[2]);
    const cap = Number(maxSlides || 99);
    return (n >= 1 && n <= cap) ? String(n) : "";
  }

  function classifyReviewText(rawText) {
    const meta = {
      ung_y: { key: "ung_y", label: "1. Điểm ưng ý", icon: "", catClass: "cat-ung_y" },
      chua_hieu: { key: "chua_hieu", label: "2. Điểm cần làm rõ", icon: "", catClass: "cat-chua_hieu" },
      cai_tien: { key: "cai_tien", label: "3. Đề xuất cải tiến", icon: "", catClass: "cat-cai_tien" },
      kho_khan: { key: "kho_khan", label: "4. Khó khăn khi dạy", icon: "", catClass: "cat-kho_khan" }
    };

    if (!rawText || !rawText.trim()) {
      return { ...meta.cai_tien, score: 0 };
    }

    const text = rawText.toLowerCase().trim();
    const stripped = text
      .replace(/^\s*(?:\[\s*slide\s*[^\]]*\]|slide\s*\d+|hd\s*\d+|hđ\s*\d+|hoạt động\s*\d+(?:\s*[–-]\s*[^:]+)?|ý\s*(?:tưởng\s+nội\s+dung|\d+)[.:]?|\d+[.)])\s*[:\-–.]?\s*/iu, "")
      .trim();
    const noQuotes = text.replace(/[“"][^”"]*[”"]/g, " ");
    const hasYesNoTail = !/(?:quyết định|làm rõ quy trình|xem xét)\s+có\s+cần/iu.test(noQuotes) &&
      /(?:^|\s)(?:cần|có|được|đúng|chưa|phải)\s+[^.?!]{2,45}\s+không\s*[.?]?$/iu.test(noQuotes);
    const hasQuestionMark = noQuotes.includes("?") || hasYesNoTail || /(?:đây là|là ý muốn).{0,35}\s+hay\s+(?:câu|lời|của)/iu.test(noQuotes);

    const scores = { ung_y: 0, chua_hieu: 0, cai_tien: 0, kho_khan: 0 };
    const addRules = (cat, rules) => {
      for (const [pat, w] of rules) {
        if (pat.test(text)) scores[cat] += w;
      }
    };

    // 1. Khó khăn khi dạy (Time pressure, cognitive overload, classroom control risks, teacher prep)
    addRules("kho_khan", [
      [/(?:thời gian|thời lượng|quỹ thời gian).{0,45}(?:ngắn|gấp|ít|chưa đủ|không đủ|thiếu|kéo dài|áp lực|cháy|chỉ có\s*\d+)/iu, 8.5],
      [/chỉ có\s*\d+\s*(?:phút|giây)/iu, 7.5],
      [/(?:hơi ngắn|khá ngắn|tương đối ngắn|quá gấp|khá gấp|không kịp|khó kịp|cháy giáo án|mất nhiều thời gian|dễ thiếu giờ|cân đối thời gian|trong thời gian ngắn|không đủ giờ)/iu, 8],
      [/trong\s+\d+\s*(?:phút|giây).{0,40}(?:khó|không kịp|gấp|ngắn|chưa đủ|vội|hơi)/iu, 7.5],
      [/khó có thể tổ chức trong/iu, 8.5],
      [/(?:khó dạy|khó quản lý|quản lý lớp|khó theo dõi|khó thực hiện|khó thao tác|khó triển khai|khó áp dụng|khó kiểm soát|khó quan sát|khó diễn đạt|khó hình dung được bài dạy|khó với học sinh|khó với trẻ)/iu, 7.5],
      [/(?:quá tải|quá dài|quá sức|quá nặng|nặng quá|rối quá|loay hoay|bị vướng|áp lực|thiếu sự sôi nổi|giảm sự hào hứng|nhanh chán|dễ chán)/iu, 7],
      [/(?:học sinh|trẻ|các em|một số em|cả lớp|nhóm).{0,45}(?:dễ mất tập trung|dễ bị mất tập trung|xôn xao|tranh giành|đùa nghịch|nói đồng thanh|gây ồn|chép nguyên văn|học vẹt|lệch hướng|còn hạn chế|còn chậm|chưa đọc thạo|gặp khó khăn|có thể hiểu nhầm|có thể nhầm|rất dễ nhầm|rất dễ.*lung tung|rất dễ vội|dễ vội|cụt lủn|bỏ qua bước|chỉ nhìn hình dạng tổng thể|có thể cho rằng|có thể nghĩ|mức độ hiểu biết.*khác nhau|vốn từ và khả năng diễn đạt|chưa quen|sẽ khó|có phản xạ|theo cảm tính)/iu, 8],
      [/(?:nếu chỉ trình chiếu|nếu không có đáp án|nếu thiếu ví dụ|nếu chưa quy định rõ|nếu hình ảnh trình chiếu nhỏ|thiết bị.{0,20}trục trặc|đường truyền|phương án thay thế)/iu, 8.5],
      [/(?:khá trừu tượng|còn trừu tượng|khái niệm trừu tượng|thuật ngữ trừu tượng|nội dung trừu tượng).{0,40}(?:lớp|học sinh|giáo viên|khó|tiết)/iu, 7.5],
      [/(?:giáo viên|gv).{0,35}(?:cần kiến thức nền|cần hiểu tương đối|cần có cách giải thích|cần câu hỏi gợi mở|cần ví dụ cụ thể|cần hướng dẫn.{0,25}(?:tránh|giải thích|quan sát|đưa ra)|khó giải thích|khó tiếp cận|mới tiếp cận|khó đánh giá)/iu, 7.5],
      [/(?:khó khăn về|khó khăn khi|khó khăn trong|ý \d+[.:]\s*khó khăn|khả năng tiếp nhận|tốc độ đọc hiểu|trẻ 6 tuổi|có thể kéo dài nếu)/iu, 8],
      [/(?:vừa phải .{1,25} vừa |vừa nghe .{1,25} vừa )/iu, 5.5]
    ]);
    if (/(?:phù hợp với|hỗ trợ|giúp)\s+học sinh\s+lớp\s*[1-5].{0,25}(?:vốn chưa|chưa đọc thạo|mới tập đọc)/iu.test(text)) {
      scores.kho_khan = Math.max(0, scores.kho_khan - 6.5);
    }

    // 2. Điểm cần làm rõ (Ambiguity, missing clarity, contradiction, open questions)
    addRules("chua_hieu", [
      [/(?:chưa hiểu|không hiểu|khó hiểu|chưa rõ|không rõ|mơ hồ|chưa nắm rõ|chưa nắm được|chưa hình dung|chưa thấy|chưa biết|không biết|chưa thể hiện|chưa nêu rõ|chưa chỉ rõ|chưa giải thích|chưa làm rõ|cần làm rõ|cần giải thích thêm|chưa chắc|không chắc)/iu, 7],
      [/(?:lúng túng|băn khoăn|thắc mắc|hoang mang|hiểu nhầm|hiểu lầm|mâu thuẫn|chồng chéo|lẫn lộn|gộp lẫn|bị gộp|bị vênh|đang vênh|vênh giữa|chưa đồng nhất|chưa thống nhất|chưa khớp|không khớp|bỏ ngỏ|chung chung|chưa hoàn chỉnh|chưa tự nhiên|mang tính kỹ thuật|khẩu lệnh nội bộ|mã hóa giáo án|thuật ngữ nội bộ|nội bộ của người soạn)/iu, 6.5],
      [/(?:ghi chú.*giáo viên|lẫn ghi chú|trộn lẫn|đặt lẫn|đang chứa.*tiêu chí|mới chỉ ghi|chỉ ghi chữ|mới chỉ hiển thị|thiếu hình ảnh minh họa|thiếu thẻ|thiếu chỉ dẫn|dấu gạch chéo|đang bị ẩn|slide ẩn|chưa thấy phần)/iu, 5.5],
      [/(?:ý nghĩa gì|mục đích gì|tại sao|vì sao|như thế nào|như nào|ra sao|là gì|nghĩa là gì|phải làm gì|cách xử lý|có ảnh hưởng|có được giải thích|có báo đúng|có hiển thị|có trình chiếu|tổ chức theo hình thức nào|dựa vào đâu|khác nhau ở điểm nào)/iu, 5.5]
    ]);
    if (hasQuestionMark) {
      scores.chua_hieu += (/^(?:nên|có thể|đề xuất|bổ sung|thêm|thay|sửa|đổi)/iu.test(stripped) && !hasYesNoTail && !noQuotes.includes("?")) ? 1 : 6.5;
    }

    // 3. Đề xuất cải tiến (Actionable proposals, UI/layout fixes, redesigns)
    const startsWithAction = /^(?:nên|cần(?:\s+(?!làm rõ|kiến thức|hiểu tương|chuẩn bị phương án))|có thể|đề xuất|gợi ý|bổ sung|thêm|thay|đổi|sửa|chỉnh|rút gọn|thu gọn|tách|ẩn|chèn|đính kèm|xóa|lược|phóng to|giảm|tăng|thiết kế phiếu|thiết kế slide|chiếu trực quan|biến slide|làm rõ\s+(?:sản phẩm|quy trình|hơn)|viết rõ ràng|hướng dẫn tổ chức|thống nhất lại|đảo câu|gắn trực tiếp|khắc phục|đặt thêm|nâng|làm mới|cập nhật|cải tiến|cung cấp|điều chỉnh|tạo bối cảnh)\b/iu.test(stripped);
    if (startsWithAction && !hasYesNoTail) {
      scores.cai_tien += 7.5;
    }
    addRules("cai_tien", [
      [/(?<![\p{L}\p{N}_])(?:nên|đề xuất)\s+(?:có|thêm|bổ sung|đổi|thay|sửa|chỉnh|lược|xóa|rút gọn|thu gọn|tách|ẩn|chèn|đính kèm|đưa|chuyển|tạo|viết|làm|thống nhất|tăng|giảm|phóng to|gắn|thiết kế|khắc phục|điều chỉnh|hướng dẫn|tổ chức|cung cấp|kiểm tra|dùng|nêu|cho|có một lượt|chọn)/iu, 7],
      [/(?<![\p{L}\p{N}_])cần\s+(?:thêm|bổ sung|đổi|thay|sửa|chỉnh|lược|xóa|rút gọn|thu gọn|tách|đưa|chuyển|viết|thống nhất|tăng|giảm|phóng to|gắn|thiết kế|khắc phục|điều chỉnh|cung cấp|cập nhật|đảo|có thêm|sắp xếp lại)/iu, 6.5],
      [/(?<![\p{L}\p{N}_])có thể\s+(?:cho học sinh|tổ chức|bổ sung|thêm|đổi|thay|dùng|đưa|thiết kế|kết hợp|chuyển|ghép|mời|yêu cầu|chỉnh|sử dụng|diễn đạt)/iu, 6],
      [/(?:thay vì|thay bằng|thay đổi(?!\s*$)|sửa lại(?!\s+khi cần)|sửa cụm|chỉnh sửa(?!\s*$)|chỉnh lại|đổi thành|đổi mã|chuyển thành|chuyển nội dung|lược bỏ|xóa bỏ|bỏ bớt|cắt bớt|rút gọn|thu gọn|phóng to|tách biệt(?=\s*\d|\s+2|\s+nhiệm)|tách làm|tách thành|đảo câu|chèn thêm|đính kèm|tận dụng khoảng trống|khắc phục lỗi|cải tiến|điều chỉnh|biến slide|hãy đặt|hãy biến|bổ sung đồng hồ|thêm đồng hồ|thêm timer|thêm phản hồi|cung cấp mẫu câu)/iu, 6],
      [/(?:cỡ chữ bị nhỏ|màu nền.*bị chói|chóe|tràn lề|bị tràn|lỗi đồng bộ|chưa thẩm mỹ|rối mắt|khô khan|đơn điệu|tẻ nhạt|dài dòng|rườm rà|bị rời rạc|không có liên kết|thiếu liên kết|chữ đè|đè lên ảnh|đặt hơi thấp|bị che)/iu, 5],
      [/(?:cụ thể hơn|rõ hơn|gần gũi hơn|ngắn gọn hơn|dễ nhìn hơn|sinh động hơn|thu hút hơn|thuận lợi hơn|tự nhiên hơn)/iu, 4.5]
    ]);
    if (/(?:nhận ra sự thay đổi|→\s*chỉnh sửa|bài có thông điệp quan trọng|kiểm tra và sửa lại khi cần|thông qua hai hành động tách biệt)/iu.test(text)) {
      scores.cai_tien = Math.max(0, scores.cai_tien - 6);
    }
    if (hasYesNoTail && scores.cai_tien > 0) {
      scores.cai_tien = Math.max(0, scores.cai_tien - 4);
    }

    // 4. Điểm ưng ý (Strengths, praise, effective pedagogical structure — Unicode-safe regexes)
    const positiveAnchors = [
      /(?<![\p{L}\p{N}_])(?:ưng ý|hài lòng|tuyệt vời|ấn tượng|tinh tế|sáng tạo|lôi cuốn|cuốn hút|hấp dẫn|tươi sáng|dễ thương|ấm áp|nhẹ nhàng|dễ chịu|sinh động|trực quan|gần gũi|đời thường|hợp lý|hợp lí|mạch lạc|logic|chặt chẽ|cô đọng|đúng trọng tâm|bám (?:khá )?sát|sát mục tiêu|đa dạng|trực diện|rất thích|thích nhất|hứng thú|hào hứng|thú vị|tốt|rất tốt|rất hay|rõ ràng|ngắn gọn|cụ thể hóa|tách ý|đầy đủ|đánh trúng|kích thích tò mò|tạo tiền đề|tạo cơ hội|tạo căn cứ|tạo cảm giác|rèn kỹ năng|rèn lắng nghe|rất phù hợp|khá phù hợp|phù hợp với|phù hợp để|dễ hiểu|dễ nhớ|dễ quan sát|dễ nhận diện|dễ liên hệ|dễ dạy|dễ làm|dễ diễn đạt|tăng tính trực quan|thông minh|bổ ích|câu hỏi ngắn|gợi mở)(?![\p{L}\p{N}_])/giu
    ];
    if (/(?:không gây chói|không bị rối|không nhàm chán|không bị thừa|ít chi tiết thừa)/iu.test(text)) {
      scores.ung_y += 6;
    }
    for (const re of positiveAnchors) {
      let m;
      while ((m = re.exec(text)) !== null) {
        const before = text.slice(Math.max(0, m.index - 22), m.index);
        const after = text.slice(m.index + m[0].length, m.index + m[0].length + 18);
        const isNegated = /(?:không|chưa|chẳng|chả|kém|thiếu|bị|chưa đủ|hơi|còn|ít)\s*(?:rất|quá|khá|được|gây|mang tính)?\s*$/iu.test(before);
        const isComparativeProposal = /^\s*hơn(?![\p{L}\p{N}_])/iu.test(after);
        if (!isNegated && !isComparativeProposal) {
          scores.ung_y += 3.5;
        }
      }
    }
    addRules("ung_y", [
      [/(?:nêu rõ được|chỉ rõ sự khác biệt|được sắp xếp theo trình tự|học sinh được (?:trải nghiệm|quan sát|thực hành|kiểm tra|thảo luận|hợp tác|chia sẻ|nhận xét|chủ động)|cách tổ chức giúp|có cơ hội tương tác|giúp học sinh (?:dễ|hiểu|nhận ra|rèn|củng cố|cân nhắc|hình dung|tập trung|vận dụng|suy nghĩ)|tạo cơ hội (?:cho|để)|giúp củng cố|giúp trẻ hào hứng|có tính thực tế|gắn với thực tế|gần với môi trường|có hiệu ứng.*hợp|làm tiền đề|bài có thông điệp quan trọng|câu hỏi có tính gợi mở|hiển thị tiến trình và điểm số)/iu, 5.5]
    ]);
    const hayMatch = text.match(/(?<![\p{L}\p{N}_])hay(?![\p{L}\p{N}_])/iu);
    if (hayMatch) {
      const before = text.slice(Math.max(0, hayMatch.index - 18), hayMatch.index);
      const after = text.slice(hayMatch.index + 3, hayMatch.index + 16);
      if (!/(?:không|chưa|chẳng|chả|kém)\s*$/iu.test(before) && !/^\s*(?:là|không|chỉ|chưa|chép|nhầm|hỏi|cần|vẽ|viết|nói|câu|ý|lời)/iu.test(after)) {
        scores.ung_y += 3.5;
      }
    }

    const hasRealProblem = scores.cai_tien >= 5 || scores.chua_hieu >= 5 || scores.kho_khan >= 5;
    if (hasRealProblem && scores.ung_y > 0) {
      scores.ung_y = Math.max(0, scores.ung_y - 4.5);
    }
    if (/^(?:nên|thay vì|thay đổi|đổi|sửa|bổ sung|chèn|thêm|tách|rút gọn|thiết kế)\b/iu.test(stripped) && !/cần làm rõ/iu.test(text)) {
      scores.cai_tien += 2;
    }

    const order = ["kho_khan", "chua_hieu", "cai_tien", "ung_y"];
    let maxKey = "cai_tien";
    let maxScore = -1;
    for (const k of order) {
      if (scores[k] > maxScore) {
        maxScore = scores[k];
        maxKey = k;
      }
    }
    if (maxScore <= 0) {
      maxKey = hasQuestionMark ? "chua_hieu" : "cai_tien";
    }

    return { ...meta[maxKey], score: maxScore };
  }

  function extractOrderKey(item) {
    const code = String(item && (item.code || item.lessonCode || item.lesson_code || item.sheet_name || "")).trim();
    const m = code.match(/(\d+(?:\.\d+)?)/);
    return m ? parseFloat(m[1]) : 9999;
  }

  function getLessonsForRound(roundNum) {
    const target = Number(roundNum || activeRound || 2);
    const list = (db.lessons || []).filter(l => getLessonRound(l) === target);
    return list.length > 0 ? list : (db.lessons || []);
  }

  function syncRoundSwitcherUI() {
    document.querySelectorAll("[data-round-btn]").forEach(btn => {
      const r = Number(btn.getAttribute("data-round-btn"));
      const isAct = r === activeRound;
      btn.classList.toggle("active", isAct);
      btn.setAttribute("aria-selected", isAct ? "true" : "false");
    });
  }

  function switchActiveRound(roundNum) {
    const nextRound = Number(roundNum) === 1 ? 1 : 2;
    if (activeRound === nextRound) return;
    activeRound = nextRound;
    try { localStorage.setItem("novastars_active_round", String(activeRound)); } catch (e) {}

    const roundLessons = getLessonsForRound(activeRound);
    const getOrder = (lid) => {
      const found = (db.lessons || []).find(l => l.id === lid);
      return found ? extractOrderKey(found) : null;
    };

    const curOrd = getOrder(currentLessonId);
    const matchedTeacher = curOrd !== null ? roundLessons.find(l => extractOrderKey(l) === curOrd) : null;
    currentLessonId = (matchedTeacher || roundLessons[0] || {}).id || currentLessonId;

    const admOrd = getOrder(adminSelectedLessonId);
    const matchedAdmin = admOrd !== null ? roundLessons.find(l => extractOrderKey(l) === admOrd) : null;
    adminSelectedLessonId = (matchedAdmin || roundLessons[0] || {}).id || adminSelectedLessonId;

    const dosOrd = getOrder(activeDossierLessonId);
    const matchedDossier = dosOrd !== null ? roundLessons.find(l => extractOrderKey(l) === dosOrd) : null;
    activeDossierLessonId = (matchedDossier || roundLessons[0] || {}).id || activeDossierLessonId;

    const reports = db.synthesis_reports || [];
    const curSynth = reports[adminSynthesisSheetIdx];
    const synthOrd = curSynth ? extractOrderKey(curSynth) : null;
    const roundReports = getSynthesisReportsForRound(activeRound);
    const matchedSynth = (synthOrd !== null ? roundReports.find(s => extractOrderKey(s) === synthOrd) : null) || roundReports[0];
    if (matchedSynth) {
      const nextIdx = reports.indexOf(matchedSynth);
      if (nextIdx >= 0) adminSynthesisSheetIdx = nextIdx;
    }

    syncRoundSwitcherUI();
    renderAll();
  }

  function setupRoundSwitchers() {
    document.querySelectorAll("[data-round-btn]").forEach(btn => {
      btn.addEventListener("click", () => {
        switchActiveRound(btn.getAttribute("data-round-btn"));
      });
    });
    syncRoundSwitcherUI();
  }

  function isNov2026ArchiveSheet(sheet) {
    if (!sheet) return false;
    return Number(sheet.round) === 1 || /Tháng\s*11\/2026/i.test(String(sheet.sheet_name || "") || String(sheet.periodLabel || ""));
  }

  function getSynthesisSheetRound(sheet) {
    return isNov2026ArchiveSheet(sheet) ? 1 : 2;
  }

  function getSynthesisReportsForRound(roundNum) {
    const target = Number(roundNum || activeRound || 2);
    const list = (db.synthesis_reports || []).filter(s => getSynthesisSheetRound(s) === target);
    return list.length > 0 ? list : (db.synthesis_reports || []);
  }

  function extractSheetPeriodLabel(sheet) {
    if (!sheet) return "";
    if (sheet.periodLabel) return String(sheet.periodLabel).trim();
    const m = String(sheet.sheet_name || "").match(/\(([^)]+)\)\s*$/);
    if (m) return m[1].trim();
    return isNov2026ArchiveSheet(sheet) ? "Tháng 11/2026" : getTodayDdMmYyyy();
  }

  function cleanDisplayLessonCode(code) {
    return String(code || "").replace(/\s*\(v\d+\)\s*$/i, "").trim();
  }

  function getTodayDdMmYyyy() {
    const now = new Date();
    const dd = String(now.getDate()).padStart(2, "0");
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const yyyy = now.getFullYear();
    return `${dd}/${mm}/${yyyy}`;
  }

  function sortLessonsAndReports(targetDb) {
    if (targetDb && Array.isArray(targetDb.lessons)) {
      targetDb.lessons.sort((a, b) => {
        const ra = getLessonRound(a);
        const rb = getLessonRound(b);
        if (ra !== rb) return ra - rb;
        return extractOrderKey(a) - extractOrderKey(b);
      });
    }
    if (targetDb && Array.isArray(targetDb.synthesis_reports)) {
      targetDb.synthesis_reports.sort((a, b) => {
        const arcA = isNov2026ArchiveSheet(a) ? 1 : 0;
        const arcB = isNov2026ArchiveSheet(b) ? 1 : 0;
        if (arcA !== arcB) return arcA - arcB;
        return extractOrderKey(a) - extractOrderKey(b);
      });
    }
    return targetDb;
  }

  function syncLatestLessons(targetDb) {
    if (!targetDb.lessons || targetDb.lessons.length === 0) {
      if (window.INITIAL_APP_DATA && Array.isArray(window.INITIAL_APP_DATA.lessons)) {
        targetDb.lessons = JSON.parse(JSON.stringify(window.INITIAL_APP_DATA.lessons));
      }
    } else if (window.INITIAL_APP_DATA && Array.isArray(window.INITIAL_APP_DATA.lessons)) {
      window.INITIAL_APP_DATA.lessons.forEach(sl => {
        const existing = targetDb.lessons.find(l => l.id === sl.id || l.code === sl.code);
        if (!existing) {
          targetDb.lessons.push(sl);
        } else {
          // Sync totalSlides & slides ONLY when canonical bundle is at least as new as existing/cloud version
          const canonVer = Number(sl.version || 0);
          const curVer = Number(existing.version || 0);
          if (sl.round && existing.round !== sl.round) {
            existing.round = sl.round;
          }
          if (canonVer >= curVer) {
            if (canonVer > curVer) existing.version = canonVer;
            if (sl.title && sl.title !== existing.title) {
              existing.title = sl.title;
            }
            if (sl.totalSlides && sl.totalSlides !== existing.totalSlides) {
              existing.totalSlides = sl.totalSlides;
            }
            if (sl.slides && Array.isArray(sl.slides)) {
              existing.slides = JSON.parse(JSON.stringify(sl.slides));
            }
            if (sl.slide_titles && Array.isArray(sl.slide_titles)) {
              existing.slide_titles = [...sl.slide_titles];
            }
          } else if ((!existing.slides || existing.slides.length === 0) && sl.slides && Array.isArray(sl.slides)) {
            existing.slides = JSON.parse(JSON.stringify(sl.slides));
          }
          if (sl.url && !existing.url) {
            existing.url = sl.url;
          }
        }
      });
    }
    if (!targetDb.synthesis_reports || !Array.isArray(targetDb.synthesis_reports) || targetDb.synthesis_reports.length === 0) {
      if (window.INITIAL_APP_DATA && Array.isArray(window.INITIAL_APP_DATA.synthesis_reports)) {
        targetDb.synthesis_reports = JSON.parse(JSON.stringify(window.INITIAL_APP_DATA.synthesis_reports));
      }
    }
    return sortLessonsAndReports(targetDb);
  }

  function loadInitialDb() {
    let resultDb = null;
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (parsed && parsed.lessons && parsed.lessons.length > 0) {
          resultDb = syncLatestLessons(parsed);
        }
      } catch (e) {}
    }
    if (!resultDb) {
      resultDb = JSON.parse(JSON.stringify(window.INITIAL_APP_DATA));
    }

    if (!resultDb.synthesis_reports || !Array.isArray(resultDb.synthesis_reports) || resultDb.synthesis_reports.length === 0) {
      if (window.INITIAL_APP_DATA && Array.isArray(window.INITIAL_APP_DATA.synthesis_reports)) {
        resultDb.synthesis_reports = JSON.parse(JSON.stringify(window.INITIAL_APP_DATA.synthesis_reports));
      }
    }

    // Auto-recover any lessons or custom teachers added in previous storage versions (V8, V7, V6, V5...)
    let recoveredCount = 0;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith("NOVASTARS_REVIEW_APP_DB") && k !== STORAGE_KEY) {
          const prevRaw = localStorage.getItem(k);
          if (!prevRaw) continue;
          const prevData = JSON.parse(prevRaw);
          if (prevData && Array.isArray(prevData.lessons)) {
            prevData.lessons.forEach(pl => {
              if (pl && (pl.code || pl.id)) {
                const exists = resultDb.lessons.some(l => (pl.id && l.id === pl.id) || (pl.code && l.code === pl.code));
                if (!exists) {
                  resultDb.lessons.push(pl);
                  recoveredCount++;
                }
              }
            });
          }
        }
      }
    } catch (e) {}

    // Restore canonical teacher list and original PINs
    const DEFAULT_TEACHERS = [
      { id: "gv-tientt", name: "Triệu Thị Tiên", pin: "1111", role: "teacher" },
      { id: "gv-tunm", name: "Tô Phương Diễm", pin: "2222", role: "teacher" },
      { id: "gv-ngan", name: "Đinh Thi Hương", pin: "3333", role: "teacher" },
      { id: "gv-mai", name: "Phạm Mỹ Linh", pin: "4444", role: "teacher" },
      { id: "gv-huong", name: "Nguyễn Minh Tú", pin: "5555", role: "teacher" },
      { id: "gv-lananh", name: "Lê Thị Lan Anh", pin: "6666", role: "teacher" }
    ];
    if (!Array.isArray(resultDb.teachers)) resultDb.teachers = [];
    DEFAULT_TEACHERS.forEach(dt => {
      const found = resultDb.teachers.find(t => t.id === dt.id || t.name.toLowerCase() === dt.name.toLowerCase());
      if (!found) {
        resultDb.teachers.push(dt);
      } else {
        found.id = dt.id;
        found.name = dt.name;
        found.pin = dt.pin;
      }
    });

    if (!Array.isArray(resultDb.bugReports)) resultDb.bugReports = [];
    if (!resultDb.presence || typeof resultDb.presence !== "object") resultDb.presence = {};
    if (!Array.isArray(resultDb.activityLogs)) resultDb.activityLogs = [];
    if (window.INITIAL_APP_DATA && window.INITIAL_APP_DATA.version_comparisons) {
      resultDb.version_comparisons = Object.assign(
        {},
        JSON.parse(JSON.stringify(window.INITIAL_APP_DATA.version_comparisons)),
        resultDb.version_comparisons && typeof resultDb.version_comparisons === "object" ? resultDb.version_comparisons : {}
      );
    } else if (!resultDb.version_comparisons || typeof resultDb.version_comparisons !== "object") {
      resultDb.version_comparisons = {};
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(resultDb));
    return resultDb;
  }

  function loadInitialUser() {
    const params = new URLSearchParams(window.location.search);
    const roleParam = params.get("role");
    const viewParam = params.get("view");
    const gvParam = params.get("gv");
    const pinParam = params.get("pin");
    const adminPin = (db.meta && db.meta.adminPin) ? String(db.meta.adminPin).trim() : "8888";

    // Direct URL for BTV (Editor / Guest - Strictly Read-only, no PIN required, never overwrite saved session):
    if (roleParam === "btv" || roleParam === "editor" || viewParam === "btv" || viewParam === "tong-hop") {
      // Nếu trình duyệt hiện tại ĐÃ đăng nhập Quản lý trước đó, giữ quyền Admin ở chế độ Xem thử BTV để luôn có nút Quay lại Quản lý
      try {
        const savedRaw = localStorage.getItem(SESSION_KEY);
        if (savedRaw) {
          const parsedSaved = JSON.parse(savedRaw);
          if (parsedSaved && (parsedSaved.role === "admin" || parsedSaved.id === UNIFIED_OWNER_TEACHER.id)) {
            isAdminView = false;
            isAdminPreviewingBtv = true;
            return parsedSaved;
          }
        }
      } catch (e) {}
      isAdminView = false;
      isAdminPreviewingBtv = false;
      return { id: "btv", name: "Biên tập viên", role: "btv" };
    }

    // Direct URL login for admin: ?gv=admin&pin=8888
    if (gvParam === "admin" && pinParam === adminPin) {
      isAdminView = true;
      return { id: "admin", name: "Ban Quản lý", role: "admin" };
    }

    // Direct URL login for teacher: ?gv=gv-thoa&pin=1111
    if (gvParam) {
      const found = db.teachers.find(t => t.id === gvParam);
      if (found && (!pinParam || found.pin === pinParam)) {
        isAdminView = false;
        return { id: found.id, name: found.name, role: "teacher" };
      }
    }

    // Check existing stored session
    const saved = localStorage.getItem(SESSION_KEY);
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (parsed && parsed.id && parsed.role !== "btv") {
          if (parsed.role === "admin") {
            isAdminView = true;
          } else {
            isAdminView = false;
          }
          return parsed;
        }
      } catch (e) {}
    }

    // Default to null -> MUST SHOW LOGIN SCREEN
    isAdminView = false;
    return null;
  }

  function isUserTyping() {
    const active = document.activeElement;
    return active && (active.tagName === "TEXTAREA" || active.tagName === "INPUT" || active.tagName === "SELECT");
  }

  async function fetchCloudDb(forceRender = false) {
    try {
      const res = await neonFetch(`${CLOUD_TABLE}?select=id,payload,updated_at`, {
        cache: "no-store"
      });
      if (!res || !res.ok) return false;
      const rows = await res.json();
      if (!Array.isArray(rows) || rows.length === 0) return false;

      let cloudConfig = null;
      const cloudReviews = [];
      const cloudPresence = [];
      const cloudUserPresence = {};
      let cloudActivityLogs = null;
      const cloudBugs = [];
      const cloudDeletedBugIds = new Set();

      rows.forEach(row => {
        if (row.id === "config" && row.payload) {
          cloudConfig = row.payload;
        } else if (row.id && row.id.startsWith("rev__") && row.payload) {
          cloudReviews.push(row.payload);
        } else if (row.id && row.id.startsWith(BTV_PRESENCE_PREFIX) && row.payload) {
          cloudPresence.push({
            ...row.payload,
            updatedAt: row.updated_at || row.payload.lastSeenAt
          });
        } else if (row.id && row.id.startsWith(ROW_PRESENCE_PREFIX) && row.payload) {
          const uid = row.payload.userId || row.id.slice(ROW_PRESENCE_PREFIX.length);
          cloudUserPresence[uid] = {
            ...row.payload,
            updatedAt: row.updated_at || row.payload.lastSeenAt
          };
        } else if (row.id === ROW_ACTIVITY_ID && row.payload && Array.isArray(row.payload.items)) {
          cloudActivityLogs = row.payload.items;
        } else if (row.id && row.id.startsWith(BUG_ROW_PREFIX) && row.payload) {
          if (row.payload.deleted) {
            if (row.payload.id) cloudDeletedBugIds.add(row.payload.id);
          } else {
            cloudBugs.push(row.payload);
          }
        }
      });

      btvPresenceRecords = cloudPresence;
      if (Object.keys(cloudUserPresence).length > 0) {
        db.presence = { ...(db.presence || {}), ...cloudUserPresence };
      }
      if (Array.isArray(cloudActivityLogs)) {
        const logMap = new Map();
        (db.activityLogs || []).forEach(item => { if (item && item.id) logMap.set(item.id, item); });
        cloudActivityLogs.forEach(item => { if (item && item.id) logMap.set(item.id, item); });
        db.activityLogs = Array.from(logMap.values())
          .sort((a, b) => (Date.parse(b.timestamp || "") || 0) - (Date.parse(a.timestamp || "") || 0))
          .slice(0, MAX_ACTIVITY_LOG_ITEMS);
      }

      // Merge bug__* rows cleanly (avoid race deletes / preserve pending local uploads)
      const cloudBugMap = new Map();
      cloudBugs.forEach(b => {
        if (b && b.id && !pendingDeleteBugIds.has(b.id) && !cloudDeletedBugIds.has(b.id)) {
          cloudBugMap.set(b.id, b);
        }
      });
      const mergedBugMap = new Map();
      cloudBugMap.forEach((cb, id) => {
        mergedBugMap.set(id, cb);
      });
      (db.bugReports || []).forEach(lb => {
        if (!lb || !lb.id || pendingDeleteBugIds.has(lb.id) || cloudDeletedBugIds.has(lb.id)) return;
        if (pendingSyncBugIds.has(lb.id)) {
          const existing = mergedBugMap.get(lb.id);
          const lbTs = Date.parse(lb.updatedAt || lb.createdAt || "") || 0;
          const cbTs = existing ? (Date.parse(existing.updatedAt || existing.createdAt || "") || 0) : 0;
          if (!existing || lbTs >= cbTs) {
            mergedBugMap.set(lb.id, lb);
            saveBugRowToCloud(lb);
          } else {
            pendingSyncBugIds.delete(lb.id);
          }
        }
      });
      db.bugReports = Array.from(mergedBugMap.values())
        .sort((a, b) => (Date.parse(b.createdAt || "") || 0) - (Date.parse(a.createdAt || "") || 0));

      const canApplyCloudConfig = !isSavingConfig && Date.now() >= configDirtyUntil;

      if (cloudConfig && canApplyCloudConfig) {
        if (Array.isArray(cloudConfig.teachers) && cloudConfig.teachers.length > 0) {
          const tMap = new Map();
          const CANONICAL_TEACHERS = [
            { id: "gv-tientt", name: "Triệu Thị Tiên", pin: "1111", role: "teacher" },
            { id: "gv-tunm", name: "Tô Phương Diễm", pin: "2222", role: "teacher" },
            { id: "gv-ngan", name: "Đinh Thi Hương", pin: "3333", role: "teacher" },
            { id: "gv-mai", name: "Phạm Mỹ Linh", pin: "4444", role: "teacher" },
            { id: "gv-huong", name: "Nguyễn Minh Tú", pin: "5555", role: "teacher" },
            { id: "gv-lananh", name: "Lê Thị Lan Anh", pin: "6666", role: "teacher" }
          ];
          CANONICAL_TEACHERS.forEach(ct => tMap.set(ct.id, ct));
          cloudConfig.teachers.forEach(ct => {
            if (!ct || !ct.id || pendingDeleteTeacherIds.has(ct.id)) return;
            const match = CANONICAL_TEACHERS.find(c => c.id === ct.id || c.name.toLowerCase() === (ct.name || "").toLowerCase());
            if (match) {
              tMap.set(match.id, { ...ct, id: match.id, name: match.name, pin: match.pin });
            } else {
              tMap.set(ct.id, ct);
            }
          });
          let hasUnsyncedTeachers = false;
          pendingAddTeachers.forEach((pt, pid) => {
            if (!tMap.has(pid)) {
              tMap.set(pid, pt);
              hasUnsyncedTeachers = true;
            } else {
              pendingAddTeachers.delete(pid);
            }
          });
          db.teachers = Array.from(tMap.values());
          populateAuthTeacherSelect();
          if (hasUnsyncedTeachers) {
            persistConfigNow();
          }
        }
        if (Array.isArray(cloudConfig.lessons) && cloudConfig.lessons.length > 0) {
          const lessonMap = new Map();
          // Keep current lessons (including any recovered or user-added lessons)
          (db.lessons || []).forEach(l => {
            const k = l.id || l.code;
            if (k) lessonMap.set(k, l);
          });
          // Merge / update with cloud lessons
          cloudConfig.lessons.forEach(l => {
            const k = l.id || l.code;
            if (k) {
              const existing = lessonMap.get(k);
              lessonMap.set(k, existing ? { ...existing, ...l } : l);
            }
          });
          const mergedLessons = Array.from(lessonMap.values());
          const hasNewLocalLessons = mergedLessons.length > cloudConfig.lessons.length;
          const hasNewerLocalCanonicalSlides = cloudConfig.lessons.some(cl => {
            const canon = (window.INITIAL_APP_DATA && window.INITIAL_APP_DATA.lessons || []).find(sl => sl.id === cl.id || sl.code === cl.code);
            return canon && Number(canon.version || 0) > Number(cl.version || 0);
          });
          db.lessons = mergedLessons;
          syncLatestLessons(db);
          if (hasNewLocalLessons || hasNewerLocalCanonicalSlides) {
            triggerAutoSave(true, true);
          }
        }
        if (cloudConfig.meta) {
          db.meta = cloudConfig.meta;
        }
        if (Array.isArray(cloudConfig.synthesis_reports) && cloudConfig.synthesis_reports.length > 0) {
          db.synthesis_reports = cloudConfig.synthesis_reports;
        } else if (!db.synthesis_reports || !Array.isArray(db.synthesis_reports) || db.synthesis_reports.length === 0) {
          if (window.INITIAL_APP_DATA && Array.isArray(window.INITIAL_APP_DATA.synthesis_reports)) {
            db.synthesis_reports = JSON.parse(JSON.stringify(window.INITIAL_APP_DATA.synthesis_reports));
          }
        }
        const canonComparisons = (window.INITIAL_APP_DATA && window.INITIAL_APP_DATA.version_comparisons)
          ? JSON.parse(JSON.stringify(window.INITIAL_APP_DATA.version_comparisons))
          : {};
        if (Object.keys(canonComparisons).length > 0) {
          db.version_comparisons = Object.assign({}, cloudConfig.version_comparisons || {}, canonComparisons);
        } else if (cloudConfig.version_comparisons && typeof cloudConfig.version_comparisons === "object") {
          db.version_comparisons = cloudConfig.version_comparisons;
        }
        sortLessonsAndReports(db);
      }

      if (cloudReviews.length > 0) {
        // Merge reviews: preserve active user's unsaved typing if currently editing
        const mergedMap = new Map();
        (db.reviews || []).forEach(r => {
          if (r.teacherId === "admin" || db.teachers.some(t => t.id === r.teacherId)) {
            mergedMap.set(`${r.lessonId}__${r.teacherId}`, r);
          }
        });
        cloudReviews.forEach(cr => {
          if (cr.teacherId !== "admin" && !db.teachers.some(t => t.id === cr.teacherId)) return;
          const key = `${cr.lessonId}__${cr.teacherId}`;
          const activeActor = getReviewActor();
          const isCurrentEditing = !forceRender && !isAdminView && isUserTyping() &&
            cr.lessonId === currentLessonId && activeActor && cr.teacherId === activeActor.id;
          if (!isCurrentEditing) {
            mergedMap.set(key, cr);
          }
        });
        db.reviews = Array.from(mergedMap.values());
      }

      localStorage.setItem(STORAGE_KEY, JSON.stringify(db));

      if (isAdminView && isUserTyping()) {
        renderBtvPresenceMonitor();
        if (activeAdminTab === "activity") {
          renderAdminActivityPanel();
        }
      } else if (forceRender || isAdminView || !isUserTyping()) {
        renderAll();
      } else {
        renderTopBar();
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  async function fetchServerDb() {
    const cloudOk = await fetchCloudDb(true);
    if (cloudOk) return;
    try {
      const res = await fetch("/api/data", { cache: "no-store" });
      if (res.ok) {
        const serverDb = await res.json();
        if (serverDb && serverDb.lessons) {
          db = syncLatestLessons(serverDb);
          localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
          renderAll();
        }
      }
    } catch (e) {}
  }

  async function saveRowsToSupabase(rowsToUpsert) {
    try {
      const res = await neonFetch(`${CLOUD_TABLE}?on_conflict=id`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Prefer": "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify(rowsToUpsert)
      });
      return Boolean(res && res.ok);
    } catch (e) {
      return false;
    }
  }

  async function deleteSupabaseRowPrefix(prefix) {
    try {
      await neonFetch(`${CLOUD_TABLE}?id=like.${encodeURIComponent(prefix)}*`, {
        method: "DELETE"
      });
    } catch (e) {}
  }

  let saveTimer = null;
  let isSavingConfig = false;
  let configDirtyUntil = 0;
  const pendingAddTeachers = new Map();
  const pendingDeleteTeacherIds = new Set();
  const pendingSyncBugIds = new Set();
  const pendingDeleteBugIds = new Set();

  async function saveBugRowToCloud(bugObj) {
    if (!bugObj || !bugObj.id) return false;
    pendingSyncBugIds.add(bugObj.id);
    const ok = await saveRowsToSupabase([{
      id: BUG_ROW_PREFIX + bugObj.id,
      payload: bugObj,
      updated_at: new Date().toISOString()
    }]);
    if (ok) {
      pendingSyncBugIds.delete(bugObj.id);
    }
    return ok;
  }

  async function deleteBugRowFromCloud(bugId) {
    if (!bugId) return false;
    pendingSyncBugIds.delete(bugId);
    pendingDeleteBugIds.add(bugId);
    try {
      const ok = await saveRowsToSupabase([{
        id: BUG_ROW_PREFIX + bugId,
        payload: { id: bugId, deleted: true, screenshotDataUrl: "", updatedAt: new Date().toISOString() },
        updated_at: new Date().toISOString()
      }]);
      if (ok) {
        pendingDeleteBugIds.delete(bugId);
        return true;
      }
    } catch (e) {}
    return false;
  }

  function postRowsKeepalive(rowsToUpsert) {
    const fire = (tok) => {
      if (!tok || !Array.isArray(rowsToUpsert) || rowsToUpsert.length === 0) return;
      fetch(`${NEON_DATA_API_URL}/${CLOUD_TABLE}?on_conflict=id`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${tok}`,
          "Content-Type": "application/json",
          "Prefer": "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify(rowsToUpsert),
        keepalive: true
      }).catch(() => {});
    };
    try {
      if (neonAnonToken && Date.now() < (neonTokenExpMs - 15000)) {
        fire(neonAnonToken);
      } else {
        getNeonBearerToken(false).then(fire).catch(() => {});
      }
    } catch (e) {}
  }

  function saveActivityLogToCloud(useKeepalive = false) {
    if (!Array.isArray(db.activityLogs)) return Promise.resolve(false);
    const itemsToSave = db.activityLogs.slice(0, MAX_ACTIVITY_LOG_ITEMS);
    const nowIso = new Date().toISOString();
    if (useKeepalive) {
      postRowsKeepalive([{
        id: ROW_ACTIVITY_ID,
        payload: { items: itemsToSave },
        updated_at: nowIso
      }]);
      return Promise.resolve(true);
    }

    activitySyncPromise = activitySyncPromise.then(async () => {
      try {
        const res = await neonFetch(`${CLOUD_TABLE}?id=eq.${encodeURIComponent(ROW_ACTIVITY_ID)}&select=payload`, {
          cache: "no-store"
        });
        if (res && res.ok) {
          const remoteRows = await res.json();
          const remoteItems = (Array.isArray(remoteRows) && remoteRows[0] && remoteRows[0].payload && Array.isArray(remoteRows[0].payload.items))
            ? remoteRows[0].payload.items
            : [];
          if (remoteItems.length > 0) {
            const merged = new Map();
            (db.activityLogs || []).forEach(it => { if (it && it.id) merged.set(it.id, it); });
            remoteItems.forEach(it => { if (it && it.id) merged.set(it.id, it); });
            db.activityLogs = Array.from(merged.values())
              .sort((a, b) => (Date.parse(b.timestamp || "") || 0) - (Date.parse(a.timestamp || "") || 0))
              .slice(0, MAX_ACTIVITY_LOG_ITEMS);
            localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
          }
        }
      } catch (e) {}
      return saveRowsToSupabase([{
        id: ROW_ACTIVITY_ID,
        payload: { items: (db.activityLogs || []).slice(0, MAX_ACTIVITY_LOG_ITEMS) },
        updated_at: new Date().toISOString()
      }]);
    }).catch(() => false);

    return activitySyncPromise;
  }

  function computeCurrentPresenceStatus() {
    if (!currentUser) return "";
    if (hasAdminPrivilege(currentUser) && (isAdminView || isAdminPreviewingBtv)) {
      if (isAdminPreviewingBtv) return "Đang xem thử giao diện BTV";
      const tabNames = {
        matrix: "Tiến độ nộp bài",
        comparison: "Nhận xét theo Bài",
        dossier: "Hồ sơ từng Giáo viên",
        synthesis: "Báo cáo BTV",
        bugs: "Báo lỗi từ GV",
        activity: "Hoạt động & Online"
      };
      return `Đang xem Quản lý: ${tabNames[activeAdminTab] || "Bảng điều khiển"}`;
    }
    const l = getCurrentLesson();
    const code = l ? l.code : "";
    if (currentViewMode === "smart") {
      return `Đang nhận xét Bài ${code} (Dòng chảy · Slide ${activeSlideNumber})`;
    }
    return `Đang nhận xét Bài ${code} (4 Sheet Excel)`;
  }

  function getCompactDeviceLabel() {
    try {
      const ua = navigator.userAgent || "";
      let browser = "Trình duyệt";
      if (/Edg\//i.test(ua)) browser = "Edge";
      else if (/CocCoc/i.test(ua) || /coc_coc_browser/i.test(ua)) browser = "Cốc Cốc";
      else if (/OPR\//i.test(ua)) browser = "Opera";
      else if (/Chrome\//i.test(ua) && !/Edg/i.test(ua)) browser = "Chrome";
      else if (/Firefox\//i.test(ua)) browser = "Firefox";
      else if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) browser = "Safari";

      let os = "";
      if (/iPhone|iPad|iPod/i.test(ua)) os = "iPhone/iPad";
      else if (/Android/i.test(ua)) os = "Android";
      else if (/Mac OS X|Macintosh/i.test(ua)) os = "Mac";
      else if (/Windows/i.test(ua)) os = "Windows";
      else if (/Linux/i.test(ua)) os = "Linux";

      return os ? `${browser} · ${os}` : browser;
    } catch (e) {
      return "";
    }
  }

  function formatShortViewerId(viewerId) {
    const raw = String(viewerId || "").trim();
    if (!raw) return "";
    const parts = raw.split("_");
    const tail = parts.length > 1 ? parts[parts.length - 1] : raw;
    return `#${tail.slice(-5)}`;
  }

  function getPresenceIdentity() {
    if (!currentUser) return null;
    if (hasAdminPrivilege(currentUser) && !isAdminView && !isAdminPreviewingBtv) {
      return getReviewActor(currentUser);
    }
    return currentUser;
  }

  function sendUserPresenceHeartbeat(options = {}) {
    if (!currentUser || currentUser.role === "btv") return;
    if (!db.presence || typeof db.presence !== "object") db.presence = {};
    const pUser = getPresenceIdentity() || currentUser;
    const customStatus = options.customStatus || "";
    const force = Boolean(options.force);
    const isOnline = options.isOnline !== undefined ? Boolean(options.isOnline) : true;
    const useKeepalive = Boolean(options.useKeepalive);

    const l = getCurrentLesson();
    const nextStatus = customStatus || computeCurrentPresenceStatus();
    const nowMs = Date.now();
    const existing = db.presence[pUser.id];
    const wasOnline = existing ? existing.isOnline !== false : true;

    if (!force && !customStatus && isOnline === wasOnline) {
      if (nextStatus === lastPresenceSentText && (nowMs - lastPresenceSentAt) < 25000) {
        return;
      }
      if ((nowMs - lastPresenceSentAt) < 8000) {
        return;
      }
    }

    const record = {
      userId: pUser.id,
      userName: pUser.name,
      role: pUser.role,
      statusText: nextStatus,
      lessonId: l ? l.id : "",
      lessonCode: l ? l.code : "",
      deviceLabel: getCompactDeviceLabel(),
      isOnline,
      lastSeenAt: new Date(nowMs).toISOString()
    };
    db.presence[pUser.id] = record;
    lastPresenceSentAt = nowMs;
    lastPresenceSentText = nextStatus;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(db));

    const rowObj = [{
      id: `${ROW_PRESENCE_PREFIX}${pUser.id}`,
      payload: record,
      updated_at: record.lastSeenAt
    }];

    if (useKeepalive) {
      postRowsKeepalive(rowObj);
    } else {
      saveRowsToSupabase(rowObj).catch(() => {});
    }
  }

  function logUserActivity(actionType, actionLabel, detail = "", lessonCode = "", options = {}) {
    if (!currentUser) return;
    const useReviewActor = Boolean(options.asTeacherActor) ||
      (hasAdminPrivilege(currentUser) && !isAdminView && !isAdminPreviewingBtv);
    const baseUser = useReviewActor ? (getReviewActor(currentUser) || currentUser) : currentUser;
    let actorId = baseUser.id;
    let actorName = baseUser.name;
    const actorRole = baseUser.role;

    if (actorRole === "btv") {
      const btvProfile = getBtvViewerProfile();
      if (!btvProfile || !btvProfile.name || !btvProfile.name.trim()) return;
      actorId = `btv:${btvProfile.viewerId}`;
      actorName = btvProfile.name.trim();
    }

    if (!Array.isArray(db.activityLogs)) db.activityLogs = [];
    const entry = {
      id: "act-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
      userId: actorId,
      userName: actorName,
      role: actorRole,
      actionType,
      actionLabel,
      detail: String(detail || ""),
      lessonCode: String(lessonCode || ""),
      timestamp: new Date().toISOString()
    };
    db.activityLogs.unshift(entry);
    if (db.activityLogs.length > MAX_ACTIVITY_LOG_ITEMS) {
      db.activityLogs = db.activityLogs.slice(0, MAX_ACTIVITY_LOG_ITEMS);
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(db));

    if (actorRole === "btv") {
      if (!options.skipHeartbeat) {
        sendBtvHeartbeat(options.isOnline !== false, Boolean(options.keepalive));
      }
    } else {
      sendUserPresenceHeartbeat({
        customStatus: `${actionLabel}${lessonCode ? " (" + lessonCode + ")" : ""}`,
        force: true,
        isOnline: options.isOnline !== false,
        useKeepalive: Boolean(options.keepalive)
      });
    }

    saveActivityLogToCloud(Boolean(options.keepalive));
  }

  function ensureUserHeartbeatStarted() {
    if (!currentUser || currentUser.role === "btv") return;
    try {
      const sesFlag = `novastars_session_logged_${currentUser.id}`;
      if (!sessionStorage.getItem(sesFlag)) {
        sessionStorage.setItem(sesFlag, "1");
        const roleDetail = currentUser.role === "admin" ? "Vai trò: Ban Quản lý" : "Vai trò: Giáo viên";
        logUserActivity("login", "Truy cập hệ thống", roleDetail);
      } else {
        sendUserPresenceHeartbeat();
      }
    } catch (e) {
      sendUserPresenceHeartbeat();
    }

    if (!userHeartbeatTimer) {
      userHeartbeatTimer = setInterval(() => {
        if (currentUser && currentUser.role !== "btv" && document.visibilityState === "visible") {
          sendUserPresenceHeartbeat();
        }
      }, USER_HEARTBEAT_INTERVAL_MS);
    }
  }

  function buildConfigRow() {
    const slimLessons = (db.lessons || []).map(l => ({
      id: l.id,
      code: l.code,
      grade: l.grade,
      themeId: l.themeId,
      round: getLessonRound(l),
      version: l.version,
      title: l.title,
      editorUrl: l.editorUrl,
      totalSlides: l.totalSlides || 18,
      slides: Array.isArray(l.slides) ? l.slides : []
    }));
    return {
      id: "config",
      payload: {
        meta: db.meta,
        teachers: db.teachers,
        lessons: slimLessons,
        synthesis_reports: db.synthesis_reports || [],
        version_comparisons: db.version_comparisons || {}
      },
      updated_at: new Date().toISOString()
    };
  }

  let manageStatusHideTimer = null;
  function showManageSaveStatus(text, state = "saving") {
    const el = document.getElementById("manageSaveStatus");
    if (!el) return;
    if (manageStatusHideTimer) {
      clearTimeout(manageStatusHideTimer);
      manageStatusHideTimer = null;
    }
    el.textContent = text;
    el.className = `manage-save-status ${state}`;
    if (state === "ok") {
      manageStatusHideTimer = setTimeout(() => {
        el.classList.add("hidden");
      }, 4500);
    }
  }

  async function persistConfigNow(customMsg = "") {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    isSavingConfig = true;
    configDirtyUntil = Date.now() + 20000;
    db.meta.updatedAt = new Date().toISOString();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(db));

    const saveText = document.getElementById("saveText");
    if (saveText) saveText.textContent = "Đang lưu cấu hình...";
    showManageSaveStatus(customMsg || "Đang đồng bộ danh sách lên Cloud...", "saving");

    let cloudSaved = false;
    try {
      cloudSaved = await saveRowsToSupabase([buildConfigRow()]);
      try {
        await fetch("/api/save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(db)
        });
      } catch (e) {}
    } finally {
      isSavingConfig = false;
    }

    const nowStr = new Date().toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
    if (cloudSaved) {
      configDirtyUntil = Date.now() + 3000;
      pendingAddTeachers.clear();
      pendingDeleteTeacherIds.clear();
      if (saveText) saveText.textContent = `Đã lưu Cloud ${nowStr}`;
      showManageSaveStatus(`Đã lưu vĩnh viễn lên Cloud (${nowStr})`, "ok");
    } else {
      if (saveText) saveText.textContent = `Lỗi lưu Cloud ${nowStr}`;
      showManageSaveStatus("Không kết nối được Cloud — đã lưu tạm trên máy, hệ thống sẽ thử lại.", "err");
    }
    return cloudSaved;
  }

  function triggerAutoSave(immediate = false, saveConfig = false) {
    db.meta.updatedAt = new Date().toISOString();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(db));

    if (saveConfig) {
      isSavingConfig = true;
      configDirtyUntil = Date.now() + 20000;
    }

    const saveText = document.getElementById("saveText");
    const nowStr = new Date().toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
    if (saveText) saveText.textContent = "Đang đồng bộ...";

    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      const rows = [];
      if (saveConfig) {
        rows.push(buildConfigRow());
      }

      const reviewActor = getReviewActor();
      if (currentUser && reviewActor && reviewActor.role === "teacher" && !isAdminView && !isAdminPreviewingBtv && currentLessonId) {
        const curRev = (db.reviews || []).find(r => r.lessonId === currentLessonId && r.teacherId === reviewActor.id);
        if (curRev) {
          curRev.updatedAt = new Date().toISOString();
          rows.push({
            id: `rev__${curRev.lessonId}__${curRev.teacherId}`,
            payload: curRev,
            updated_at: new Date().toISOString()
          });
          const nowMs = Date.now();
          const prevEditAt = lastEditActivityAtByLesson[currentLessonId] || 0;
          if ((nowMs - prevEditAt) >= 60000 && hasReviewContent(curRev)) {
            lastEditActivityAtByLesson[currentLessonId] = nowMs;
            const curLesson = (db.lessons || []).find(l => l.id === currentLessonId);
            const lessonCode = curLesson ? curLesson.code : "";
            let filledCount = 0;
            CRITERIA_META.forEach(cm => {
              const cData = curRev.criteria && curRev.criteria[cm.key];
              if (!cData) return;
              filledCount += ensureCriterionPoints(cData).filter(p => (p.text && p.text.trim().length > 0) || (p.images && p.images.length > 0)).length;
            });
            logUserActivity("edit_review", "Đang cập nhật nhận xét", `${lessonCode || currentLessonId} (${filledCount} ý kiến)`, lessonCode, { asTeacherActor: true });
          }
        }
      }

      let cloudSaved = false;
      try {
        if (rows.length > 0) {
          const uniqueRows = Array.from(new Map(rows.map(item => [item.id, item])).values());
          cloudSaved = await saveRowsToSupabase(uniqueRows);
        }
        try {
          await fetch("/api/save", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(db)
          });
        } catch (e) {}
      } finally {
        if (saveConfig) {
          isSavingConfig = false;
          if (cloudSaved) {
            configDirtyUntil = Date.now() + 3000;
            pendingAddTeachers.clear();
            pendingDeleteTeacherIds.clear();
          }
        }
      }

      if (saveText) {
        saveText.textContent = cloudSaved ? `Đã lưu Cloud ${nowStr}` : `Đã lưu ${nowStr}`;
      }
    }, immediate ? 50 : 350);
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function getCurrentLesson() {
    const roundLessons = getLessonsForRound(activeRound);
    return roundLessons.find(l => l.id === currentLessonId) || roundLessons[0] || db.lessons[0];
  }

  function createEmptyPoint(slideStr = "") {
    return {
      id: "pt-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
      slide: slideStr ? String(slideStr) : "",
      text: "",
      images: []
    };
  }

  function ensureCriterionPoints(cData) {
    if (Array.isArray(cData.points) && cData.points.length > 0) {
      cData.points.forEach(pt => {
        if (!Array.isArray(pt.images)) pt.images = [];
        if (pt.slide == null) pt.slide = "";
        if (pt.text == null) pt.text = "";
      });
      return cData.points;
    }

    // Migrate legacy single text / slides / images into individual points
    const rawText = (cData.text || "").trim();
    const legacySlides = Array.isArray(cData.slides) ? cData.slides : [];
    const legacyImages = Array.isArray(cData.images) ? cData.images : [];

    if (!rawText && legacyImages.length === 0) {
      cData.points = [createEmptyPoint(legacySlides[0] || "")];
      return cData.points;
    }

    const lines = rawText
      .split(/\n+/)
      .map(l => l.replace(/^[•\-*]\s*/, "").trim())
      .filter(Boolean);

    if (lines.length === 0) {
      const pt = createEmptyPoint(legacySlides[0] || "");
      pt.images = [...legacyImages];
      cData.points = [pt];
      return cData.points;
    }

    cData.points = lines.map((line, idx) => {
      let slideVal = legacySlides[idx] ? String(legacySlides[idx]) : "";
      let cleanedLine = line;
      const m = line.match(/^\[?Slide\s*(\d+)\]?\s*[:\-]?\s*(.*)$/i);
      if (m) {
        slideVal = m[1];
        cleanedLine = m[2].trim();
      }
      const pt = createEmptyPoint(slideVal);
      pt.text = cleanedLine;
      if (idx === 0 && legacyImages.length > 0) {
        pt.images = [...legacyImages];
      }
      return pt;
    });

    syncCriterionSummaryFromPoints(cData);
    return cData.points;
  }

  function syncCriterionSummaryFromPoints(cData) {
    const pts = cData.points || [];
    const slideSet = new Set();
    const allImages = [];
    const textLines = [];

    pts.forEach(pt => {
      const t = (pt.text || "").trim();
      const s = (pt.slide || "").trim();
      const imgs = pt.images || [];
      if (s && !isNaN(Number(s))) {
        slideSet.add(Number(s));
      }
      imgs.forEach(im => allImages.push(im));
      if (t || imgs.length > 0) {
        const prefix = s ? `[Slide ${s}]: ` : "";
        textLines.push(`• ${prefix}${t || "(Đính kèm ảnh)"}`);
      }
    });

    cData.slides = Array.from(slideSet).sort((a, b) => a - b);
    cData.images = allImages;
    cData.text = textLines.join("\n");
  }

  function getOrCreateReview(lessonId, teacherId, teacherName) {
    let rev = db.reviews.find(r => r.lessonId === lessonId && (
      r.teacherId === teacherId ||
      (r.teacherName && teacherName && (
        r.teacherName.trim().toLowerCase() === teacherName.trim().toLowerCase() ||
        r.teacherName.toLowerCase().includes(teacherName.toLowerCase()) ||
        teacherName.toLowerCase().includes(r.teacherName.toLowerCase())
      ))
    ));
    if (!rev) {
      rev = {
        id: `rev-${teacherId}-${lessonId}-${Date.now()}`,
        lessonId,
        teacherId,
        teacherName,
        status: "draft",
        updatedAt: new Date().toISOString(),
        criteria: {
          ung_y: { slides: [], text: "", images: [], points: [createEmptyPoint()] },
          chua_hieu: { slides: [], text: "", images: [], points: [createEmptyPoint()] },
          cai_tien: { slides: [], text: "", images: [], points: [createEmptyPoint()] },
          kho_khan: { slides: [], text: "", images: [], points: [createEmptyPoint()] }
        }
      };
      db.reviews.push(rev);
    } else {
      rev.teacherId = teacherId;
      if (teacherName) rev.teacherName = teacherName;
    }
    CRITERIA_META.forEach(cm => {
      if (!rev.criteria[cm.key]) {
        rev.criteria[cm.key] = { slides: [], text: "", images: [], points: [createEmptyPoint()] };
      }
      ensureCriterionPoints(rev.criteria[cm.key]);
    });
    return rev;
  }

  function renderLessonSidebar() {
    const listEl = document.getElementById("sidebarLessonsList");
    if (!listEl) return;

    const isTeacherRole = Boolean(currentUser && currentUser.role === "teacher");
    if (isTeacherRole) {
      activeRound = 2;
    }
    const sidebarRoundEl = document.getElementById("sidebarRoundSwitcher");
    if (sidebarRoundEl) {
      sidebarRoundEl.classList.toggle("hidden", isTeacherRole);
    }

    syncRoundSwitcherUI();
    const roundLessons = getLessonsForRound(activeRound);
    if (isTeacherRole && roundLessons.length > 0 && !roundLessons.some(l => l.id === currentLessonId)) {
      currentLessonId = roundLessons[0].id;
    }
    const countEl = document.getElementById("lblSidebarTotalLessons");
    if (countEl) countEl.textContent = `${roundLessons.length} bài`;

    const searchInput = document.getElementById("sidebarSearchInput");
    const clearBtn = document.getElementById("btnSidebarClearSearch");
    if (searchInput && clearBtn) {
      if (searchInput.value.trim().length > 0) {
        clearBtn.classList.remove("hidden");
      } else {
        clearBtn.classList.add("hidden");
      }
    }

    const query = sidebarSearchQuery.trim().toLowerCase();

    // Filter matching lessons
    const filteredLessons = roundLessons.filter(l => {
      if (!query) return true;
      const codeMatch = (l.code || "").toLowerCase().includes(query);
      const titleMatch = (l.title || "").toLowerCase().includes(query);
      const gradeMatch = (l.grade || "").toLowerCase().includes(query);
      return codeMatch || titleMatch || gradeMatch;
    });

    if (filteredLessons.length === 0) {
      listEl.innerHTML = `
        <div style="padding: 28px 14px; text-align: center; color: var(--ink-muted); font-size: 13px; line-height: 1.5;">
          Không tìm thấy bài giảng nào phù hợp với từ khóa "<strong>${escapeHtml(sidebarSearchQuery)}</strong>".
        </div>
      `;
      return;
    }

    // Group by Grade
    const gradeOrder = ["Khối 1", "Khối 2", "Khối 3", "Khối 4", "Khối 5"];
    const grouped = {};
    filteredLessons.forEach(l => {
      const g = l.grade || "Khối khác";
      if (!grouped[g]) grouped[g] = [];
      grouped[g].push(l);
    });

    // Sort grades
    const sortedGrades = Object.keys(grouped).sort((a, b) => {
      const idxA = gradeOrder.indexOf(a);
      const idxB = gradeOrder.indexOf(b);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a.localeCompare(b);
    });

    listEl.innerHTML = "";

    sortedGrades.forEach(gradeName => {
      const lessonsInGrade = grouped[gradeName];
      const groupEl = document.createElement("div");
      groupEl.className = "sidebar-grade-group";

      const titleEl = document.createElement("div");
      titleEl.className = "grade-group-title";
      titleEl.innerHTML = `
        <span>${escapeHtml(gradeName)}</span>
        <span style="font-size: 10.5px; opacity: 0.8; font-weight: 700;">${lessonsInGrade.length} bài</span>
      `;
      groupEl.appendChild(titleEl);

      const itemsWrap = document.createElement("div");
      itemsWrap.className = "grade-lessons-list";

      lessonsInGrade.forEach(lesson => {
        const itemBtn = document.createElement("button");
        itemBtn.type = "button";
        const isActive = lesson.id === currentLessonId;
        itemBtn.className = "sidebar-lesson-item" + (isActive ? " active" : "");
        itemBtn.dataset.sidebarLessonId = lesson.id;

        // Compute status for current teacher or for admin
        let statusHtml = "";
        if (hasAdminPrivilege(currentUser) && isAdminView) {
          const submittedTeachers = db.teachers.filter(t => {
            const rev = db.reviews.find(r => r.lessonId === lesson.id && (r.teacherId === t.id || r.teacherName === t.name));
            return rev && rev.status === "submitted";
          }).length;
          statusHtml = `<span class="sidebar-item-status ${submittedTeachers > 0 ? 'done' : 'empty'}">${submittedTeachers}/${db.teachers.length} cô nộp</span>`;
        } else if (currentUser) {
          const actor = getReviewActor() || currentUser;
          const rev = db.reviews.find(r => r.lessonId === lesson.id && (r.teacherId === actor.id || r.teacherName === actor.name));
          const hasContent = rev && hasReviewContent(rev);
          if (rev && rev.status === "submitted" && hasContent) {
            statusHtml = `<span class="sidebar-item-status done">Đã nộp</span>`;
          } else if (hasContent) {
            statusHtml = `<span class="sidebar-item-status draft">Đang soạn</span>`;
          } else {
            statusHtml = `<span class="sidebar-item-status empty">Chưa làm</span>`;
          }
        }

        itemBtn.innerHTML = `
          <div class="sidebar-item-top">
            <span class="sidebar-item-code">${escapeHtml(lesson.code)}</span>
            ${statusHtml}
          </div>
          <div class="sidebar-item-title">${escapeHtml(lesson.title)}</div>
        `;

        itemBtn.addEventListener("click", () => {
          const changedLesson = currentLessonId !== lesson.id;
          currentLessonId = lesson.id;
          if (changedLesson && currentUser && currentUser.role !== "btv" && !isAdminView && !isAdminPreviewingBtv) {
            logUserActivity("view_lesson", "Mở xem bài giảng", `${lesson.code} — ${lesson.title}`, lesson.code, { asTeacherActor: true });
          }
          renderLessonSidebar();
          if (isAdminView) {
            renderAdminDashboard();
          } else {
            renderQuickSlideStrip();
            renderCriteriaForm();
          }
          // Close mobile sidebar if open
          const sb = document.getElementById("lessonSidebar");
          const bd = document.getElementById("sidebarBackdrop");
          if (sb) sb.classList.remove("open");
          if (bd) bd.classList.add("hidden");
        });

        itemsWrap.appendChild(itemBtn);
      });

      groupEl.appendChild(itemsWrap);
      listEl.appendChild(groupEl);
    });
  }

  function updateSidebarUI() {
    const sidebar = document.getElementById("lessonSidebar");
    const toggleBtn = document.getElementById("btnToggleSidebar");
    const toggleIcon = document.getElementById("btnToggleSidebarIcon");
    const toggleText = document.getElementById("btnToggleSidebarText");
    const inlineOpenBtn = document.getElementById("btnInlineOpenSidebar");
    const isMobile = window.innerWidth <= 900;

    if (isMobile) {
      if (sidebar) sidebar.classList.remove("collapsed");
      if (inlineOpenBtn) inlineOpenBtn.classList.add("hidden");
      if (toggleBtn) {
        toggleBtn.classList.remove("is-collapsed");
        toggleBtn.title = "Đóng/mở danh sách bài";
      }
      if (toggleIcon) toggleIcon.textContent = "☰";
      if (toggleText) toggleText.textContent = "Danh sách bài";
    } else {
      if (sidebar) {
        sidebar.classList.toggle("collapsed", isSidebarCollapsed);
      }
      if (toggleBtn) {
        toggleBtn.classList.toggle("is-collapsed", isSidebarCollapsed);
        toggleBtn.title = isSidebarCollapsed ? "Mở danh sách bài (Alt+B)" : "Ẩn danh sách bài sang bên (Alt+B)";
      }
      if (toggleIcon) {
        toggleIcon.textContent = "☰";
      }
      if (toggleText) {
        toggleText.textContent = isSidebarCollapsed ? "Hiện danh sách" : "Ẩn danh sách";
      }
      if (inlineOpenBtn) {
        inlineOpenBtn.classList.toggle("hidden", !isSidebarCollapsed);
      }
    }
  }

  function toggleSidebar(forceOpen) {
    const isMobile = window.innerWidth <= 900;
    const sidebar = document.getElementById("lessonSidebar");
    const backdrop = document.getElementById("sidebarBackdrop");

    if (isMobile) {
      if (!sidebar) return;
      const willOpen = typeof forceOpen === "boolean" ? forceOpen : !sidebar.classList.contains("open");
      sidebar.classList.toggle("open", willOpen);
      if (backdrop) backdrop.classList.toggle("hidden", !willOpen);
    } else {
      if (typeof forceOpen === "boolean") {
        isSidebarCollapsed = !forceOpen;
      } else {
        isSidebarCollapsed = !isSidebarCollapsed;
      }
      try {
        localStorage.setItem("novastars_sidebar_collapsed", isSidebarCollapsed ? "true" : "false");
      } catch (e) {}
      updateSidebarUI();
    }
  }

  function setupSidebar() {
    const searchInput = document.getElementById("sidebarSearchInput");
    const clearBtn = document.getElementById("btnSidebarClearSearch");
    if (searchInput) {
      searchInput.addEventListener("input", (e) => {
        sidebarSearchQuery = e.target.value;
        renderLessonSidebar();
      });
    }
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        if (searchInput) searchInput.value = "";
        sidebarSearchQuery = "";
        renderLessonSidebar();
        if (searchInput) searchInput.focus();
      });
    }
    const toggleBtn = document.getElementById("btnToggleSidebar");
    const collapseBtn = document.getElementById("btnCollapseSidebar");
    const inlineOpenBtn = document.getElementById("btnInlineOpenSidebar");
    const sidebar = document.getElementById("lessonSidebar");
    const backdrop = document.getElementById("sidebarBackdrop");

    if (toggleBtn) {
      toggleBtn.addEventListener("click", () => {
        toggleSidebar();
      });
    }
    if (collapseBtn) {
      collapseBtn.addEventListener("click", () => {
        toggleSidebar(false);
      });
    }
    if (inlineOpenBtn) {
      inlineOpenBtn.addEventListener("click", () => {
        toggleSidebar(true);
      });
    }
    if (backdrop && sidebar) {
      backdrop.addEventListener("click", () => {
        sidebar.classList.remove("open");
        backdrop.classList.add("hidden");
      });
    }

    // Hotkey: Alt + B
    document.addEventListener("keydown", (e) => {
      if (e.altKey && (e.key === "b" || e.key === "B")) {
        e.preventDefault();
        toggleSidebar();
      }
    });

    window.addEventListener("resize", () => {
      updateSidebarUI();
    });

    updateSidebarUI();
  }

  function renderTopBar() {
    if (!currentUser) return;
    const nav = document.getElementById("lessonNav");
    nav.innerHTML = "";
    getLessonsForRound(activeRound).forEach(lesson => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lesson-pill" + (lesson.id === currentLessonId ? " active" : "");
      btn.textContent = `${lesson.code} (${lesson.grade})`;
      btn.title = lesson.title;
      btn.addEventListener("click", () => {
        const changedLesson = currentLessonId !== lesson.id;
        currentLessonId = lesson.id;
        if (changedLesson && currentUser && currentUser.role !== "btv" && !isAdminView && !isAdminPreviewingBtv) {
          logUserActivity("view_lesson", "Mở xem bài giảng", `${lesson.code} — ${lesson.title}`, lesson.code, { asTeacherActor: true });
        }
        renderAll();
      });
      nav.appendChild(btn);
    });

    const nameEl = document.getElementById("currentUserName");
    const dotEl = document.querySelector(".user-dot");
    const btnToggleAdmin = document.getElementById("btnToggleAdmin");
    const btnToggleSidebar = document.getElementById("btnToggleSidebar");
    const btnTopSave = document.getElementById("btnTopSave");
    const btnTopOpenSynthesis = document.getElementById("btnTopOpenSynthesis");
    const btnTopBug = document.getElementById("btnTopOpenBugReport");
    const badgeTopBug = document.getElementById("badgeTopBugCount");
    const openBugsCount = (db.bugReports || []).filter(b => b && b.status !== "resolved").length;
    if (btnTopBug) {
      btnTopBug.classList.toggle("hidden", currentUser.role === "btv");
    }
    if (badgeTopBug) {
      badgeTopBug.textContent = String(openBugsCount);
      badgeTopBug.classList.toggle("hidden", openBugsCount === 0);
    }

    if (hasAdminPrivilege(currentUser)) {
      nameEl.textContent = "Phạm Mỹ Linh (GV · Quản lý)";
      if (dotEl) dotEl.style.background = isAdminView ? "#F59E0B" : "#FB7185";
      // Unified Phạm Mỹ Linh (Teacher) + Admin view toggle
      btnToggleAdmin.classList.remove("hidden");
      btnToggleAdmin.textContent = isAdminView ? "Xem phiếu GV" : "Về Quản lý";
      if (btnToggleSidebar) btnToggleSidebar.classList.toggle("hidden", isAdminView || isAdminPreviewingBtv);
      if (btnTopSave) btnTopSave.classList.toggle("hidden", isAdminView || isAdminPreviewingBtv);

      if (btnTopOpenSynthesis) {
        btnTopOpenSynthesis.classList.toggle("hidden", isAdminView || isAdminPreviewingBtv);
        btnTopOpenSynthesis.onclick = () => {
          isAdminPreviewingBtv = false;
          isAdminView = true;
          activeAdminTab = "synthesis";
          clearBtvUrlParam();
          renderAll();
          const pSynth = document.getElementById("adminPanelSynthesis");
          if (pSynth) pSynth.scrollIntoView({ behavior: "smooth", block: "start" });
        };
      }
    } else if (currentUser.role === "btv") {
      const btvProfile = getBtvViewerProfile();
      nameEl.textContent = btvProfile.name
        ? `${btvProfile.name} (BTV · Chỉ xem)`
        : "Biên tập viên (Chỉ xem)";
      if (dotEl) dotEl.style.background = "#0284C7";
      // STRICT ROLE ISOLATION: Hide all admin & teacher tools for BTV
      btnToggleAdmin.classList.add("hidden");
      if (btnTopOpenSynthesis) btnTopOpenSynthesis.classList.add("hidden");
      if (btnToggleSidebar) btnToggleSidebar.classList.add("hidden");
      if (btnTopSave) btnTopSave.classList.add("hidden");
    } else {
      nameEl.textContent = currentUser.name;
      if (dotEl) dotEl.style.background = "#FB7185";
      // CRITICAL: HIDE ADMIN BUTTON COMPLETELY FOR TEACHERS
      btnToggleAdmin.classList.add("hidden");
      if (btnTopOpenSynthesis) btnTopOpenSynthesis.classList.add("hidden");
      if (btnToggleSidebar) btnToggleSidebar.classList.remove("hidden");
      if (btnTopSave) btnTopSave.classList.remove("hidden");
    }
  }

  function updateQuickBarTargetLabel() {
    const found = CRITERIA_META.find(c => c.key === activeCritKey) || CRITERIA_META[0];
    const ptIdx = (activePointIdxByCrit[activeCritKey] || 0) + 1;
    const lbl = document.getElementById("lblQuickBarTarget");
    if (lbl) {
      lbl.innerHTML = `Bấm số Slide để gán cho <strong>Ý ${ptIdx}</strong> (hoặc tạo ý mới) trong mục <strong>${escapeHtml(found.title)}</strong>:`;
    }
  }

  function renderQuickSlideStrip() {
    const lesson = getCurrentLesson();
    if (!lesson) return;

    document.getElementById("linkOpenHdTab").href = lesson.editorUrl;

    const total = (lesson.slides && lesson.slides.length) ? lesson.slides.length : (lesson.totalSlides || 19);
    document.getElementById("lblCurrentLessonMeta").textContent =
      `${lesson.grade || ""} · ${total} slides trên HD Tương tác`;

    updateQuickBarTargetLabel();

    const strip = document.getElementById("slideNumStrip");
    strip.innerHTML = "";
    for (let i = 1; i <= total; i++) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "num-btn";
      b.textContent = i;
      b.title = `Gán Slide ${i} vào ý đang chọn (hoặc thêm ý mới cho Slide ${i})`;
      b.addEventListener("click", () => {
        assignOrAddSlidePoint(activeCritKey, i);
      });
      strip.appendChild(b);
    }
  }

  function buildSlideOptionsHtml(totalSlides, selectedSlide, slidesList) {
    const selStr = String(selectedSlide || "");
    let html = `<option value="" ${selStr === "" ? "selected" : ""}>Chung cả bài</option>`;
    for (let i = 1; i <= totalSlides; i++) {
      const isSel = selStr === String(i) ? "selected" : "";
      let titleSuffix = "";
      if (slidesList && slidesList[i - 1] && slidesList[i - 1].tieuDe) {
        titleSuffix = ` - ${slidesList[i - 1].tieuDe}`;
      }
      html += `<option value="${i}" ${isSel}>Slide ${i}${escapeHtml(titleSuffix)}</option>`;
    }
    return html;
  }

  function renderCriteriaForm(focusTarget = null) {
    const lesson = getCurrentLesson();
    if (!lesson) return;

    const totalSlides = (lesson.slides && lesson.slides.length) ? lesson.slides.length : (lesson.totalSlides || 19);

    document.getElementById("lblCurrentLessonCode").textContent = lesson.code;
    document.getElementById("lblCurrentLessonTitle").textContent = lesson.title;

    const actor = getReviewActor() || currentUser;
    const rev = getOrCreateReview(lesson.id, actor.id, actor.name);
    const statusPill = document.getElementById("reviewStatusPill");
    if (rev.status === "submitted") {
      statusPill.textContent = "Đã nộp";
      statusPill.className = "status-pill submitted";
    } else {
      statusPill.textContent = "Đang soạn";
      statusPill.className = "status-pill";
    }

    // Update Announcement Banner display
    const updateBanner = document.getElementById("updateBanner");
    if (updateBanner) {
      const dismissed = localStorage.getItem("novastars_update_banner_dismissed");
      if (dismissed === "true") {
        updateBanner.classList.add("hidden");
      } else {
        updateBanner.classList.remove("hidden");
      }
    }

    // Update Mode Toggle Button text
    const btnToggleMode = document.getElementById("btnToggleMode");
    if (btnToggleMode) {
      if (currentViewMode === "smart") {
        btnToggleMode.innerHTML = "4 Sheet Excel";
        btnToggleMode.title = "Chuyển sang chế độ xem dạng 4 Sheet Excel";
      } else {
        btnToggleMode.innerHTML = "Dòng chảy Slide (Mới)";
        btnToggleMode.title = "Chuyển sang chế độ Dòng chảy Slide & Tự động phân loại";
      }
    }

    const smartFlowEl = document.getElementById("smartSlideFlow");
    const classicSheetEl = document.getElementById("classicSheetContainer");

    if (currentViewMode === "smart") {
      if (smartFlowEl) smartFlowEl.classList.remove("hidden");
      if (classicSheetEl) classicSheetEl.classList.add("hidden");
      renderSmartSlideFlow();
      return;
    } else {
      if (smartFlowEl) smartFlowEl.classList.add("hidden");
      if (classicSheetEl) classicSheetEl.classList.remove("hidden");
    }

    const stack = document.getElementById("criteriaStack");
    stack.innerHTML = "";

    // 1. Render Excel Sheet Nav Tabs
    const sheetNav = document.getElementById("excelSheetNav");
    if (sheetNav) {
      sheetNav.innerHTML = "";
      CRITERIA_META.forEach((cm, idx) => {
        const cData = rev.criteria[cm.key];
        const points = ensureCriterionPoints(cData);
        const filledCount = points.filter(p => p.text.trim().length > 0 || (p.images && p.images.length > 0)).length;
        const icons = ["", "", "", ""];

        const tabBtn = document.createElement("button");
        tabBtn.type = "button";
        tabBtn.className = "excel-sheet-tab" + (cm.key === activeCritKey ? " active" : "") + ` sheet-tab-${cm.key}`;
        tabBtn.setAttribute("role", "tab");
        tabBtn.setAttribute("aria-selected", cm.key === activeCritKey ? "true" : "false");
        tabBtn.innerHTML = `
          <span class="sheet-tab-title">${escapeHtml(cm.title)}</span>
          <span class="sheet-tab-count">${filledCount > 0 ? `${filledCount} ý` : "0"}</span>
        `;
        tabBtn.addEventListener("click", () => {
          activeCritKey = cm.key;
          renderCriteriaForm();
          updateQuickBarTargetLabel();
        });
        sheetNav.appendChild(tabBtn);
      });
    }

    CRITERIA_META.forEach((cm, idx) => {
      const cData = rev.criteria[cm.key];
      const points = ensureCriterionPoints(cData);
      if (activePointIdxByCrit[cm.key] >= points.length) {
        activePointIdxByCrit[cm.key] = Math.max(0, points.length - 1);
      }

      const filledCount = points.filter(p => p.text.trim().length > 0 || (p.images && p.images.length > 0)).length;

      const card = document.createElement("div");
      card.className = "criterion-card" + (activeCritKey === cm.key ? " active-sheet focused-card" : "");
      card.dataset.crit = cm.key;

      const pointsHtml = points
        .map((pt, pIdx) => {
          const isActPoint = (activeCritKey === cm.key && activePointIdxByCrit[cm.key] === pIdx);
          const imgsHtml = (pt.images || [])
            .map((imgSrc, iIdx) => `
              <div class="attached-thumb-wrap">
                <img src="${imgSrc}" alt="Ảnh của Ý ${pIdx + 1}" data-preview-img="${imgSrc}">
                <button type="button" class="btn-del-img" data-del-pt-img="${pIdx}:${iIdx}" title="Xóa ảnh này">✕</button>
              </div>
            `)
            .join("");

          return `
            <div class="point-item ${isActPoint ? "active-point" : ""}" data-point-wrap="${cm.key}:${pIdx}">
              <div class="point-top-row">
                <div class="point-left-meta">
                  <span class="point-index-badge">Ý ${pIdx + 1}</span>
                  <select class="point-slide-select" data-slide-select="${cm.key}:${pIdx}" aria-label="Chọn Slide cho Ý ${pIdx + 1}">
                    ${buildSlideOptionsHtml(totalSlides, pt.slide, lesson.slides)}
                  </select>
                </div>
                <button type="button" class="btn-del-point" data-del-point="${cm.key}:${pIdx}" title="Xóa ý này">
                  ✕ Xóa ý
                </button>
              </div>

              <textarea
                class="point-textarea"
                data-point-textarea="${cm.key}:${pIdx}"
                placeholder="${escapeHtml(cm.placeholder)}"
              >${escapeHtml(pt.text || "")}</textarea>

              <div class="point-footer">
                <div class="attached-images-list">${imgsHtml}</div>
                <div class="point-img-actions">
                  <button type="button" class="btn-paste-clipboard" data-paste-btn="${cm.key}:${pIdx}" title="Chụp màn hình xong bấm nút này để dán ảnh ngay vào Ý ${pIdx + 1}">
                    Dán ảnh vừa chụp
                  </button>
                  <label class="btn-upload-file" title="Chọn file ảnh có sẵn trong máy tính (có thể chọn nhiều ảnh)">
                    Chọn ảnh từ máy
                    <input type="file" accept="image/*" multiple hidden data-upload-pt="${cm.key}:${pIdx}">
                  </label>
                </div>
              </div>
            </div>
          `;
        })
        .join("");

      card.innerHTML = `
        <div class="criterion-header">
          <span class="crit-title">
            ${escapeHtml(cm.title)}
            <span class="crit-count-badge">${filledCount > 0 ? `${filledCount} ý đã ghi` : `${points.length} ô`}</span>
          </span>
          <button type="button" class="btn-add-point-head" data-add-point="${cm.key}">
            + Thêm ý mới
          </button>
        </div>
        <div class="criterion-body">
          <div class="points-list">${pointsHtml}</div>
          <button type="button" class="btn-add-point-bottom" data-add-point="${cm.key}">
            + Thêm ý nhận xét tiếp theo vào mục "${escapeHtml(cm.title)}"
          </button>
          <div class="sheet-footer-nav">
            ${idx > 0 ? `<button type="button" class="btn-sheet-step prev" data-goto-crit="${CRITERIA_META[idx - 1].key}">← Sheet trước: ${escapeHtml(CRITERIA_META[idx - 1].title)}</button>` : `<div></div>`}
            ${idx < CRITERIA_META.length - 1 ? `<button type="button" class="btn-sheet-step next" data-goto-crit="${CRITERIA_META[idx + 1].key}">Sang Sheet tiếp: ${escapeHtml(CRITERIA_META[idx + 1].title)} →</button>` : `<div></div>`}
          </div>
        </div>
      `;

      // Sheet nav step buttons
      card.querySelectorAll("[data-goto-crit]").forEach(btn => {
        btn.addEventListener("click", () => {
          activeCritKey = btn.dataset.gotoCrit;
          renderCriteriaForm();
          updateQuickBarTargetLabel();
        });
      });

      // Add new point handlers
      card.querySelectorAll(`[data-add-point="${cm.key}"]`).forEach(btn => {
        btn.addEventListener("click", () => {
          activeCritKey = cm.key;
          points.push(createEmptyPoint(""));
          activePointIdxByCrit[cm.key] = points.length - 1;
          syncCriterionSummaryFromPoints(cData);
          triggerAutoSave();
          renderCriteriaForm({ critKey: cm.key, pointIdx: points.length - 1 });
          updateQuickBarTargetLabel();
        });
      });

      // Slide select change
      card.querySelectorAll("[data-slide-select]").forEach(sel => {
        sel.addEventListener("change", () => {
          const [, idxStr] = sel.dataset.slideSelect.split(":");
          const pIdx = Number(idxStr);
          activeCritKey = cm.key;
          activePointIdxByCrit[cm.key] = pIdx;
          points[pIdx].slide = sel.value;
          syncCriterionSummaryFromPoints(cData);
          rev.updatedAt = new Date().toISOString();
          triggerAutoSave();
          updateQuickBarTargetLabel();
        });
      });

      // Delete point handler
      card.querySelectorAll("[data-del-point]").forEach(delBtn => {
        delBtn.addEventListener("click", () => {
          const [, idxStr] = delBtn.dataset.delPoint.split(":");
          const pIdx = Number(idxStr);
          if (points.length <= 1) {
            points[0].text = "";
            points[0].slide = "";
            points[0].images = [];
          } else {
            points.splice(pIdx, 1);
          }
          activePointIdxByCrit[cm.key] = Math.max(0, Math.min(pIdx, points.length - 1));
          syncCriterionSummaryFromPoints(cData);
          rev.updatedAt = new Date().toISOString();
          triggerAutoSave();
          renderCriteriaForm();
        });
      });

      // Textarea focus, input, and per-point Ctrl+V image paste!
      card.querySelectorAll("[data-point-textarea]").forEach(ta => {
        const [, idxStr] = ta.dataset.pointTextarea.split(":");
        const pIdx = Number(idxStr);

        ta.addEventListener("focus", () => {
          activeCritKey = cm.key;
          activePointIdxByCrit[cm.key] = pIdx;
          updateQuickBarTargetLabel();
          document.querySelectorAll(".criterion-card").forEach(el => {
            el.classList.toggle("focused-card", el.dataset.crit === activeCritKey);
          });
          document.querySelectorAll(".point-item").forEach(el => {
            el.classList.toggle("active-point", el.dataset.pointWrap === `${cm.key}:${pIdx}`);
          });
        });

        ta.addEventListener("input", () => {
          points[pIdx].text = ta.value;
          syncCriterionSummaryFromPoints(cData);
          rev.updatedAt = new Date().toISOString();
          triggerAutoSave();
        });

        ta.addEventListener("paste", async e => {
          const items = (e.clipboardData && e.clipboardData.items) || [];
          for (let i = 0; i < items.length; i++) {
            if (items[i].type.indexOf("image") !== -1) {
              e.preventDefault();
              const file = items[i].getAsFile();
              if (file) {
                const compressed = await compressImageFile(file);
                points[pIdx].images.push(compressed);
                syncCriterionSummaryFromPoints(cData);
                rev.updatedAt = new Date().toISOString();
                triggerAutoSave();
                renderCriteriaForm({ critKey: cm.key, pointIdx: pIdx });
              }
            }
          }
        });
      });

      // 1-click Paste Image from Clipboard button per point
      card.querySelectorAll("[data-paste-btn]").forEach(pBtn => {
        pBtn.addEventListener("click", async () => {
          const [, idxStr] = pBtn.dataset.pasteBtn.split(":");
          const pIdx = Number(idxStr);
          try {
            if (navigator.clipboard && navigator.clipboard.read) {
              const clipItems = await navigator.clipboard.read();
              let foundImage = false;
              for (const item of clipItems) {
                const imgType = item.types.find(t => t.startsWith("image/"));
                if (imgType) {
                  const blob = await item.getType(imgType);
                  const compressed = await compressImageFile(blob);
                  points[pIdx].images.push(compressed);
                  syncCriterionSummaryFromPoints(cData);
                  rev.updatedAt = new Date().toISOString();
                  triggerAutoSave();
                  renderCriteriaForm({ critKey: cm.key, pointIdx: pIdx });
                  foundImage = true;
                }
              }
              if (!foundImage) {
                alert("Chưa có ảnh chụp màn hình trong bộ nhớ tạm.\n\nCách chụp màn hình:\n• Máy Windows: Nhấn Windows + Shift + S rồi kéo chuột khoanh vùng ảnh.\n• Máy Mac: Nhấn Cmd + Shift + Ctrl + 4 rồi kéo chuột khoanh vùng.\nSau đó bấm lại nút 'Dán ảnh vừa chụp' này nhé!");
              }
            } else {
              alert("Hãy bấm chuột vào ô chữ của Ý này rồi nhấn Ctrl + V (hoặc Cmd + V) để dán ảnh vừa chụp nhé!");
            }
          } catch (err) {
            alert("Hãy bấm chuột vào ô chữ của Ý này rồi nhấn Ctrl + V (hoặc Cmd + V) để dán ảnh vừa chụp nhé!");
          }
        });
      });

      // File upload per point (Hỗ trợ chọn 1 hoặc nhiều ảnh cùng lúc)
      card.querySelectorAll("[data-upload-pt]").forEach(fInp => {
        fInp.addEventListener("change", async e => {
          const [, idxStr] = fInp.dataset.uploadPt.split(":");
          const pIdx = Number(idxStr);
          const files = Array.from(e.target.files || []).filter(f => f.type && f.type.startsWith("image/"));
          if (files.length > 0) {
            for (const file of files) {
              const compressed = await compressImageFile(file);
              points[pIdx].images.push(compressed);
            }
            syncCriterionSummaryFromPoints(cData);
            rev.updatedAt = new Date().toISOString();
            triggerAutoSave();
            renderCriteriaForm({ critKey: cm.key, pointIdx: pIdx });
          }
        });
      });

      // Drag and drop image directly onto point-item in Classic mode
      card.querySelectorAll(".point-item").forEach(pItem => {
        let pDragCounter = 0;
        const [, idxStr] = (pItem.dataset.pointWrap || "").split(":");
        const pIdx = Number(idxStr);
        pItem.addEventListener("dragenter", e => {
          e.preventDefault();
          e.stopPropagation();
          pDragCounter++;
          pItem.classList.add("drag-active");
        });
        pItem.addEventListener("dragover", e => {
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
          pItem.classList.add("drag-active");
        });
        pItem.addEventListener("dragleave", e => {
          e.preventDefault();
          e.stopPropagation();
          pDragCounter--;
          if (pDragCounter <= 0) {
            pDragCounter = 0;
            pItem.classList.remove("drag-active");
          }
        });
        pItem.addEventListener("drop", async e => {
          e.preventDefault();
          e.stopPropagation();
          pDragCounter = 0;
          pItem.classList.remove("drag-active");
          const dt = e.dataTransfer;
          if (!dt) return;
          const files = Array.from(dt.files || []).filter(f => f.type && f.type.startsWith("image/"));
          if (files.length > 0) {
            for (const file of files) {
              const compressed = await compressImageFile(file);
              points[pIdx].images.push(compressed);
            }
            syncCriterionSummaryFromPoints(cData);
            rev.updatedAt = new Date().toISOString();
            triggerAutoSave();
            renderCriteriaForm({ critKey: cm.key, pointIdx: pIdx });
          }
        });
      });

      // Delete image from a specific point
      card.querySelectorAll("[data-del-pt-img]").forEach(btn => {
        btn.addEventListener("click", () => {
          const [pIdxStr, iIdxStr] = btn.dataset.delPtImg.split(":");
          const pIdx = Number(pIdxStr);
          const iIdx = Number(iIdxStr);
          if (points[pIdx] && points[pIdx].images) {
            points[pIdx].images.splice(iIdx, 1);
            syncCriterionSummaryFromPoints(cData);
            rev.updatedAt = new Date().toISOString();
            triggerAutoSave();
            renderCriteriaForm({ critKey: cm.key, pointIdx: pIdx });
          }
        });
      });

      // Lightbox preview
      card.querySelectorAll("[data-preview-img]").forEach(imgEl => {
        imgEl.addEventListener("click", () => {
          document.getElementById("lightboxImg").src = imgEl.dataset.previewImg;
          document.getElementById("lightboxDialog").showModal();
        });
      });

      stack.appendChild(card);
    });

    if (focusTarget) {
      const targetTa = document.querySelector(`[data-point-textarea="${focusTarget.critKey}:${focusTarget.pointIdx}"]`);
      if (targetTa) {
        targetTa.focus();
        targetTa.setSelectionRange(targetTa.value.length, targetTa.value.length);
      }
    }
  }

  function setViewMode(mode) {
    const prev = currentViewMode;
    currentViewMode = mode;
    localStorage.setItem("novastars_ui_view_mode", mode);
    if (prev !== mode && currentUser && currentUser.role !== "btv" && !isAdminView && !isAdminPreviewingBtv) {
      const l = getCurrentLesson();
      logUserActivity("switch_mode", "Đổi chế độ nhận xét", mode === "smart" ? "Dòng chảy Slide" : "4 Sheet Excel", l ? l.code : "", { asTeacherActor: true });
    }
    renderCriteriaForm();
  }

  function setupModeControls() {
    const btnToggleMode = document.getElementById("btnToggleMode");
    if (btnToggleMode) {
      btnToggleMode.addEventListener("click", () => {
        setViewMode(currentViewMode === "smart" ? "classic" : "smart");
      });
    }

    const btnOpenGuide = document.getElementById("btnOpenGuide");
    if (btnOpenGuide) {
      btnOpenGuide.addEventListener("click", () => {
        const guideDlg = document.getElementById("guideDialog");
        if (guideDlg) guideDlg.showModal();
      });
    }

    const btnApplyUpdate = document.getElementById("btnApplyUpdate");
    if (btnApplyUpdate) {
      btnApplyUpdate.addEventListener("click", () => {
        localStorage.setItem("novastars_update_banner_dismissed", "true");
        const banner = document.getElementById("updateBanner");
        if (banner) banner.classList.add("hidden");
        setViewMode("smart");

        // Automatically show visual guide modal on first update activation
        const seen = localStorage.getItem("novastars_guide_seen");
        if (!seen) {
          localStorage.setItem("novastars_guide_seen", "true");
          const guideDlg = document.getElementById("guideDialog");
          if (guideDlg) guideDlg.showModal();
        }
      });
    }

    const btnDismissUpdate = document.getElementById("btnDismissUpdate");
    if (btnDismissUpdate) {
      btnDismissUpdate.addEventListener("click", () => {
        localStorage.setItem("novastars_update_banner_dismissed", "true");
        const banner = document.getElementById("updateBanner");
        if (banner) banner.classList.add("hidden");
      });
    }
  }

  function renderSmartSlideFlow() {
    const smartContainer = document.getElementById("smartSlideFlow");
    if (!smartContainer) return;

    const lesson = getCurrentLesson();
    if (!lesson) return;
    const totalSlides = (lesson.slides && lesson.slides.length) ? lesson.slides.length : (lesson.totalSlides || 19);

    if (activeSlideNumber > totalSlides && activeSlideNumber !== "chung") {
      activeSlideNumber = 1;
    }

    const actor = getReviewActor() || currentUser;
    const rev = getOrCreateReview(lesson.id, actor.id, actor.name);

    // Collect all points across all 4 criteria
    let allPoints = [];
    CRITERIA_META.forEach(cm => {
      const cData = rev.criteria[cm.key];
      const pts = ensureCriterionPoints(cData);
      pts.forEach((pt, pIdx) => {
        if (pt.text.trim().length > 0 || (pt.images && pt.images.length > 0)) {
          allPoints.push({
            ...pt,
            critKey: cm.key,
            critTitle: cm.title,
            originalPointIdx: pIdx
          });
        }
      });
    });

    // Points for active slide
    const currentSlidePoints = allPoints.filter(p => {
      if (activeSlideNumber === "chung") {
        return !p.slide || p.slide === "" || p.slide === "chung";
      }
      return String(p.slide || "") === String(activeSlideNumber);
    });

    // 1. Build Stepper HTML
    let slidePillsHtml = "";
    for (let s = 1; s <= totalSlides; s++) {
      const count = allPoints.filter(p => String(p.slide || "") === String(s)).length;
      const isActive = (String(activeSlideNumber) === String(s));
      const dotHtml = count > 0 ? `<span class="smart-pill-dot" title="${count} ý kiến"></span>` : "";
      const slideInfo = (lesson.slides && lesson.slides[s - 1]) ? lesson.slides[s - 1] : null;
      const slideTitle = slideInfo && slideInfo.tieuDe ? `Slide ${s}: ${slideInfo.tieuDe}` : `Slide ${s}`;
      slidePillsHtml += `
        <button type="button" class="smart-slide-pill ${isActive ? "active" : ""}" data-smart-slide="${s}" title="${escapeHtml(slideTitle)}">
          ${s} ${dotHtml}
        </button>
      `;
    }
    const chungCount = allPoints.filter(p => !p.slide || p.slide === "" || p.slide === "chung").length;
    const isChungActive = (activeSlideNumber === "chung");
    const chungDot = chungCount > 0 ? `<span class="smart-pill-dot" title="${chungCount} ý kiến"></span>` : "";
    slidePillsHtml += `
      <button type="button" class="smart-slide-pill ${isChungActive ? "active" : ""}" data-smart-slide="chung" title="Nhận xét chung cả bài">
        Chung ${chungDot}
      </button>
    `;

    const canPrev = (activeSlideNumber !== 1 && activeSlideNumber !== "chung");
    const canNext = (activeSlideNumber !== totalSlides && activeSlideNumber !== "chung");

    // 2. Active category classification default
    const defaultCat = userSelectedCategoryOverride
      ? {
          key: userSelectedCategoryOverride,
          label: (CRITERIA_META.find(c => c.key === userSelectedCategoryOverride) || CRITERIA_META[0]).title,
          icon: "",
          catClass: `cat-${userSelectedCategoryOverride}`
        }
      : classifyReviewText("");

    // 3. Staged Images HTML
    const stagedImgsHtml = stagedSmartImages.map((src, idx) => `
      <div class="attached-thumb-wrap">
        <img src="${src}" alt="Ảnh đính kèm" data-preview-img="${src}">
        <button type="button" class="btn-del-img" data-del-staged-img="${idx}">✕</button>
      </div>
    `).join("");

    // 4. Feed points list
    const displayedPoints = (smartFeedFilter === "all") ? allPoints : currentSlidePoints;
    let feedHtml = "";
    if (displayedPoints.length === 0) {
      feedHtml = `
        <div class="smart-note-empty">
          <span>Chưa có ý kiến nhận xét nào ${smartFeedFilter === "all" ? "cho bài giảng này" : `cho Slide ${activeSlideNumber}`}.</span>
          <span style="font-size:12px;">Cô hãy gõ suy nghĩ vào ô trên và bấm <strong>Lưu ý kiến</strong> nhé!</span>
        </div>
      `;
    } else {
      feedHtml = displayedPoints.map(p => {
        const imgs = (p.images || []).map(src => `
          <div class="attached-thumb-wrap">
            <img src="${src}" alt="Ảnh" data-preview-img="${src}">
          </div>
        `).join("");

        return `
          <div class="smart-note-card" data-note-card-id="${p.critKey}:${p.originalPointIdx}">
            <div class="smart-note-top">
              <div class="smart-note-tags">
                <div class="smart-cat-select-wrap">
                  <select class="smart-note-cat-select ${p.critKey}" data-move-point="${p.critKey}:${p.originalPointIdx}" title="Bấm để chọn chuyển ý này sang mục khác">
                    <option value="ung_y" ${p.critKey === "ung_y" ? "selected" : ""}>1. Điểm ưng ý</option>
                    <option value="chua_hieu" ${p.critKey === "chua_hieu" ? "selected" : ""}>2. Cần làm rõ</option>
                    <option value="cai_tien" ${p.critKey === "cai_tien" ? "selected" : ""}>3. Đề xuất cải tiến</option>
                    <option value="kho_khan" ${p.critKey === "kho_khan" ? "selected" : ""}>4. Khó khăn khi dạy</option>
                  </select>
                </div>
                <span class="smart-slide-tag">${p.slide ? `Slide ${escapeHtml(p.slide)}` : "Chung cả bài"}</span>
              </div>
              <button type="button" class="btn-del-point" data-del-smart-pt="${p.critKey}:${p.originalPointIdx}" title="Xóa ý này">
                ✕ Xóa
              </button>
            </div>
            <div class="smart-note-text">${escapeHtml(p.text)}</div>
            ${imgs ? `<div class="attached-images-list" style="margin-top:6px;">${imgs}</div>` : ""}
          </div>
        `;
      }).join("");
    }

    // 5. Mini Criteria Summary
    const counts = {
      ung_y: allPoints.filter(p => p.critKey === "ung_y").length,
      chua_hieu: allPoints.filter(p => p.critKey === "chua_hieu").length,
      cai_tien: allPoints.filter(p => p.critKey === "cai_tien").length,
      kho_khan: allPoints.filter(p => p.critKey === "kho_khan").length
    };

    smartContainer.innerHTML = `
      <!-- 1. SLIDE STEPPER & STRIP -->
      <div class="smart-stepper-card">
        <button type="button" class="btn-slide-nav" id="btnSlideNavPrev" ${canPrev ? "" : "disabled"}>
          ◀ Slide trước
        </button>
        <div class="smart-slides-scroll" id="smartSlidesScroll">
          ${slidePillsHtml}
        </div>
        <button type="button" class="btn-slide-nav" id="btnSlideNavNext" ${canNext ? "" : "disabled"}>
          Slide sau ▶
        </button>
      </div>

      <!-- INLINE VISUAL QUICK TIPS BAR -->
      <div class="smart-tips-bar">
        <div class="smart-tips-left">
          <div class="smart-tips-text">
            <strong>Mẹo nhanh:</strong> Cô có thể bấm ghim trực tiếp mục nhận xét ở thanh chọn bên dưới, hoặc gõ tự nhiên để máy tự phân loại (Enter để lưu ngay).
          </div>
        </div>
        <button type="button" class="btn-open-guide-inline" id="btnOpenGuideInline">
          Xem hướng dẫn chi tiết
        </button>
      </div>

      <!-- 2. SMART COMPOSER -->
      <div class="smart-composer-card">
        <div class="smart-composer-head">
          <div class="composer-target-info">
            <span class="composer-target-label">Đang nhận xét cho:</span>
            <select class="composer-slide-select" id="composerSlideSelect" aria-label="Chọn Slide nhận xét">
              ${buildSlideOptionsHtml(totalSlides, activeSlideNumber === "chung" ? "" : activeSlideNumber, lesson.slides)}
            </select>
          </div>

          <div class="smart-cat-pills-bar" role="group" aria-label="Chọn thẻ nhận xét">
            <button type="button" class="btn-cat-pill auto ${!userSelectedCategoryOverride ? "active" : ""}" data-cat-choice="auto" title="Tự động nhận diện (AI) theo nội dung cô gõ">
              <span>Tự động (AI)</span>
            </button>
            <button type="button" class="btn-cat-pill ung_y ${userSelectedCategoryOverride === "ung_y" ? "active pinned" : ""}" data-cat-choice="ung_y" title="Ghim mục 1: Điểm ưng ý / Khen ngợi">
              <span>1. Ưng ý</span>
            </button>
            <button type="button" class="btn-cat-pill chua_hieu ${userSelectedCategoryOverride === "chua_hieu" ? "active pinned" : ""}" data-cat-choice="chua_hieu" title="Ghim mục 2: Điểm cần làm rõ / Thắc mắc">
              <span>2. Cần làm rõ</span>
            </button>
            <button type="button" class="btn-cat-pill cai_tien ${userSelectedCategoryOverride === "cai_tien" ? "active pinned" : ""}" data-cat-choice="cai_tien" title="Ghim mục 3: Đề xuất cải tiến / Góp ý">
              <span>3. Cải tiến</span>
            </button>
            <button type="button" class="btn-cat-pill kho_khan ${userSelectedCategoryOverride === "kho_khan" ? "active pinned" : ""}" data-cat-choice="kho_khan" title="Ghim mục 4: Khó khăn khi tổ chức dạy">
              <span>4. Khó khăn</span>
            </button>
          </div>
        </div>

        <div class="smart-composer-body">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
            <span class="composer-cat-status ${userSelectedCategoryOverride ? "pinned" : ""}" id="composerCatStatus">
              ${userSelectedCategoryOverride
                ? `Đã ghim: <strong>${defaultCat.label}</strong> (Ý kiến sẽ lưu cố định vào mục này, không đổi khi gõ)`
                : `AI đang tự nhận diện: <strong>${defaultCat.label}</strong>`}
            </span>
          </div>

          <textarea
            class="smart-composer-textarea"
            id="smartComposerTextarea"
            placeholder="Ví dụ: 'Nên thêm đồng hồ 2 phút ở slide này...' hoặc 'Học sinh rất thích tranh vẽ robot mở đầu...' (Cô có thể chọn ghim thẻ ở trên hoặc để AI tự động phân loại)"
          ></textarea>

          <div class="attached-images-list ${stagedSmartImages.length ? "" : "hidden"}" id="smartStagedImgs">
            ${stagedImgsHtml}
          </div>

          <div class="smart-composer-footer">
            <div class="point-img-actions">
              <button type="button" class="btn-paste-clipboard" id="btnPasteSmartImg" title="Chụp màn hình xong bấm nút này để dán ảnh ngay">
                Dán ảnh vừa chụp
              </button>
              <label class="btn-upload-file" title="Chọn file ảnh từ máy tính (có thể chọn nhiều ảnh)">
                Chọn ảnh từ máy
                <input type="file" accept="image/*" multiple hidden id="inputUploadSmartImg">
              </label>
            </div>

            <button type="button" class="btn-smart-save" id="btnSaveSmartNote">
              + Lưu ý kiến (Enter)
            </button>
          </div>
        </div>
      </div>

      <!-- 3. FEED OF NOTES -->
      <div class="smart-feed-section">
        <div class="smart-feed-head">
          <span class="smart-feed-title">
            Ý kiến đã ghi ${smartFeedFilter === "all" ? `toàn bài (${allPoints.length} ý)` : `cho Slide ${activeSlideNumber} (${currentSlidePoints.length} ý)`}
          </span>
          <div class="smart-feed-filters">
            <button type="button" class="btn-feed-filter ${smartFeedFilter === "current" ? "active" : ""}" data-smart-filter="current">
              Chỉ Slide ${activeSlideNumber} (${currentSlidePoints.length})
            </button>
            <button type="button" class="btn-feed-filter ${smartFeedFilter === "all" ? "active" : ""}" data-smart-filter="all">
              Tất cả các Slide (${allPoints.length})
            </button>
          </div>
        </div>

        <div class="smart-feed-list">
          ${feedHtml}
        </div>
      </div>

      <!-- 4. SUMMARY AT BOTTOM -->
      <div class="smart-crit-summary">
        <div class="smart-summary-head">
          <span class="smart-summary-title">Tổng kết 4 Tiêu chí bài này (Đã ghi tổng cộng ${allPoints.length} ý)</span>
          <button type="button" class="btn-open-side" id="btnSwitchToClassicSheet">
            Xem chi tiết dạng 4 Sheet Excel
          </button>
        </div>
        <div class="smart-summary-grid">
          <div class="smart-summary-card c1" data-switch-to-sheet="ung_y" title="Bấm để xem riêng Sheet 1">
            <span class="smart-summary-card-title">1. Điểm ưng ý</span>
            <span class="smart-summary-card-count">${counts.ung_y} ý</span>
          </div>
          <div class="smart-summary-card c2" data-switch-to-sheet="chua_hieu" title="Bấm để xem riêng Sheet 2">
            <span class="smart-summary-card-title">2. Điểm cần làm rõ</span>
            <span class="smart-summary-card-count">${counts.chua_hieu} ý</span>
          </div>
          <div class="smart-summary-card c3" data-switch-to-sheet="cai_tien" title="Bấm để xem riêng Sheet 3">
            <span class="smart-summary-card-title">3. Đề xuất cải tiến</span>
            <span class="smart-summary-card-count">${counts.cai_tien} ý</span>
          </div>
          <div class="smart-summary-card c4" data-switch-to-sheet="kho_khan" title="Bấm để xem riêng Sheet 4">
            <span class="smart-summary-card-title">4. Khó khăn khi dạy</span>
            <span class="smart-summary-card-count">${counts.kho_khan} ý</span>
          </div>
        </div>
      </div>
    `;

    attachSmartFlowHandlers(smartContainer, rev, totalSlides);
  }

  function attachSmartFlowHandlers(container, rev, totalSlides) {
    // 1. Stepper navigation
    const btnPrev = container.querySelector("#btnSlideNavPrev");
    if (btnPrev) {
      btnPrev.addEventListener("click", () => {
        if (activeSlideNumber === "chung") {
          activeSlideNumber = totalSlides;
        } else if (activeSlideNumber > 1) {
          activeSlideNumber--;
        }
        renderSmartSlideFlow();
      });
    }

    const btnNext = container.querySelector("#btnSlideNavNext");
    if (btnNext) {
      btnNext.addEventListener("click", () => {
        if (activeSlideNumber === "chung") {
          activeSlideNumber = 1;
        } else if (activeSlideNumber < totalSlides) {
          activeSlideNumber++;
        }
        renderSmartSlideFlow();
      });
    }

    container.querySelectorAll("[data-smart-slide]").forEach(btn => {
      btn.addEventListener("click", () => {
        const val = btn.dataset.smartSlide;
        activeSlideNumber = (val === "chung" ? "chung" : Number(val));
        renderSmartSlideFlow();
      });
    });

    const composerSel = container.querySelector("#composerSlideSelect");
    if (composerSel) {
      composerSel.addEventListener("change", () => {
        activeSlideNumber = composerSel.value ? Number(composerSel.value) : "chung";
        renderSmartSlideFlow();
      });
    }

    // 2. Category selection via Pills Bar
    container.querySelectorAll("[data-cat-choice]").forEach(pill => {
      pill.addEventListener("click", () => {
        const choice = pill.dataset.catChoice;
        if (choice === "auto") {
          userSelectedCategoryOverride = null;
        } else {
          userSelectedCategoryOverride = choice;
        }
        renderSmartSlideFlow();
        const newTa = container.querySelector("#smartComposerTextarea");
        if (newTa) newTa.focus();
      });
    });

    // 3. Real-time NLP classification on textarea (Active only when NOT pinned)
    const ta = container.querySelector("#smartComposerTextarea");
    const catStatusEl = container.querySelector("#composerCatStatus");

    if (ta) {
      ta.focus();
      ta.addEventListener("input", () => {
        if (!userSelectedCategoryOverride) {
          const cat = classifyReviewText(ta.value);
          const detectedSlide = activeSlideNumber === "chung" ? extractLeadingSlideNumber(ta.value, totalSlides) : "";
          if (catStatusEl) {
            catStatusEl.className = "composer-cat-status";
            catStatusEl.innerHTML = detectedSlide
              ? `AI đang tự nhận diện: <strong>${cat.label}</strong> · <strong>Slide ${detectedSlide}</strong>`
              : `AI đang tự nhận diện: <strong>${cat.label}</strong>`;
          }
        }
      });

      ta.addEventListener("keydown", e => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          saveCurrentSmartNote();
        }
      });

      // Paste image directly into Smart Composer textarea
      ta.addEventListener("paste", async e => {
        const items = (e.clipboardData && e.clipboardData.items) || [];
        let hasImg = false;
        for (let i = 0; i < items.length; i++) {
          if (items[i].type && items[i].type.startsWith("image/")) {
            e.preventDefault();
            const file = items[i].getAsFile();
            if (file) {
              const compressed = await compressImageFile(file);
              stagedSmartImages.push(compressed);
              hasImg = true;
            }
          }
        }
        if (hasImg) {
          renderSmartSlideFlow();
        }
      });
    }

    // Drag and drop image directly onto Smart Composer card
    const composerCard = container.querySelector(".smart-composer-card");
    if (composerCard) {
      let cDragCounter = 0;
      composerCard.addEventListener("dragenter", e => {
        e.preventDefault();
        e.stopPropagation();
        cDragCounter++;
        composerCard.classList.add("drag-active");
      });
      composerCard.addEventListener("dragover", e => {
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
        composerCard.classList.add("drag-active");
      });
      composerCard.addEventListener("dragleave", e => {
        e.preventDefault();
        e.stopPropagation();
        cDragCounter--;
        if (cDragCounter <= 0) {
          cDragCounter = 0;
          composerCard.classList.remove("drag-active");
        }
      });
      composerCard.addEventListener("drop", async e => {
        e.preventDefault();
        e.stopPropagation();
        cDragCounter = 0;
        composerCard.classList.remove("drag-active");
        const dt = e.dataTransfer;
        if (!dt) return;
        const files = Array.from(dt.files || []).filter(f => f.type && f.type.startsWith("image/"));
        if (files.length > 0) {
          for (const file of files) {
            const compressed = await compressImageFile(file);
            stagedSmartImages.push(compressed);
          }
          renderSmartSlideFlow();
        }
      });
    }

    // 4. Save Note function
    function saveCurrentSmartNote() {
      if (!ta) return;
      const textVal = ta.value.trim();
      if (!textVal && stagedSmartImages.length === 0) {
        ta.focus();
        return;
      }

      const catKey = userSelectedCategoryOverride || classifyReviewText(textVal).key;
      const slideVal = (activeSlideNumber === "chung" ? extractLeadingSlideNumber(textVal, totalSlides) : String(activeSlideNumber));

      const cData = rev.criteria[catKey];
      const pts = ensureCriterionPoints(cData);

      // If only 1 empty point exists, replace it, else push
      if (pts.length === 1 && !pts[0].text.trim() && (!pts[0].images || pts[0].images.length === 0)) {
        pts[0].text = textVal;
        pts[0].slide = slideVal;
        pts[0].images = [...stagedSmartImages];
      } else {
        pts.push({
          id: "pt_" + Date.now() + "_" + Math.random().toString(36).substr(2, 6),
          text: textVal,
          slide: slideVal,
          images: [...stagedSmartImages],
          createdAt: new Date().toISOString()
        });
      }

      syncCriterionSummaryFromPoints(cData);
      rev.updatedAt = new Date().toISOString();
      triggerAutoSave();

      // Reset composer
      ta.value = "";
      stagedSmartImages = [];
      userSelectedCategoryOverride = null;

      renderSmartSlideFlow();
    }

    const btnSave = container.querySelector("#btnSaveSmartNote");
    if (btnSave) {
      btnSave.addEventListener("click", saveCurrentSmartNote);
    }

    // 5. Paste & Upload Image for Composer
    const btnPaste = container.querySelector("#btnPasteSmartImg");
    if (btnPaste) {
      btnPaste.addEventListener("click", async () => {
        try {
          const items = await navigator.clipboard.read();
          for (const item of items) {
            for (const type of item.types) {
              if (type.startsWith("image/")) {
                const blob = await item.getType(type);
                const compressed = await compressImageFile(blob);
                stagedSmartImages.push(compressed);
                renderSmartSlideFlow();
                return;
              }
            }
          }
          alert("Không tìm thấy ảnh trong bộ nhớ tạm (clipboard). Cô hãy chụp màn hình trước nhé!");
        } catch (err) {
          alert("Trình duyệt cần quyền truy cập Clipboard để dán ảnh. Hoặc cô có thể dùng nút 'Chọn ảnh từ máy'.");
        }
      });
    }

    const inputUpload = container.querySelector("#inputUploadSmartImg");
    if (inputUpload) {
      inputUpload.addEventListener("change", async e => {
        const files = Array.from(e.target.files || []).filter(f => f.type && f.type.startsWith("image/"));
        if (files.length > 0) {
          for (const file of files) {
            const compressed = await compressImageFile(file);
            stagedSmartImages.push(compressed);
          }
          renderSmartSlideFlow();
        }
      });
    }

    container.querySelectorAll("[data-del-staged-img]").forEach(btn => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.delStagedImg);
        stagedSmartImages.splice(idx, 1);
        renderSmartSlideFlow();
      });
    });

    // 6. Delete Note in Feed
    container.querySelectorAll("[data-del-smart-pt]").forEach(btn => {
      btn.addEventListener("click", () => {
        const [cKey, pIdxStr] = btn.dataset.delSmartPt.split(":");
        const pIdx = Number(pIdxStr);
        const cData = rev.criteria[cKey];
        const pts = ensureCriterionPoints(cData);
        if (pts.length <= 1) {
          pts[0].text = "";
          pts[0].slide = "";
          pts[0].images = [];
        } else {
          pts.splice(pIdx, 1);
        }
        syncCriterionSummaryFromPoints(cData);
        rev.updatedAt = new Date().toISOString();
        triggerAutoSave();
        renderSmartSlideFlow();
      });
    });

    // 7. Move category on existing note card via explicit Dropdown Select
    container.querySelectorAll("[data-move-point]").forEach(sel => {
      sel.addEventListener("change", () => {
        const [oldKey, pIdxStr] = sel.dataset.movePoint.split(":");
        const pIdx = Number(pIdxStr);
        const newKey = sel.value;
        if (newKey === oldKey) return;

        const oldPoints = ensureCriterionPoints(rev.criteria[oldKey]);
        const pointData = oldPoints[pIdx];
        if (!pointData) return;

        // Remove from old
        oldPoints.splice(pIdx, 1);
        if (oldPoints.length === 0) {
          oldPoints.push(createEmptyPoint(""));
        }
        syncCriterionSummaryFromPoints(rev.criteria[oldKey]);

        // Add to new
        const newPoints = ensureCriterionPoints(rev.criteria[newKey]);
        if (newPoints.length === 1 && !newPoints[0].text.trim() && (!newPoints[0].images || newPoints[0].images.length === 0)) {
          newPoints[0] = pointData;
        } else {
          newPoints.push(pointData);
        }
        syncCriterionSummaryFromPoints(rev.criteria[newKey]);

        rev.updatedAt = new Date().toISOString();
        triggerAutoSave();

        // Preserve scroll position so page doesn't jump
        const currentScrollY = window.scrollY;
        renderSmartSlideFlow();
        window.scrollTo({ top: currentScrollY, behavior: "instant" });
      });
    });

    // 8. Feed Filter Toggle
    container.querySelectorAll("[data-smart-filter]").forEach(btn => {
      btn.addEventListener("click", () => {
        smartFeedFilter = btn.dataset.smartFilter;
        renderSmartSlideFlow();
      });
    });

    // 9. Switch to Classic Sheet
    const btnSwitchClassic = container.querySelector("#btnSwitchToClassicSheet");
    if (btnSwitchClassic) {
      btnSwitchClassic.addEventListener("click", () => {
        setViewMode("classic");
      });
    }

    container.querySelectorAll("[data-switch-to-sheet]").forEach(card => {
      card.addEventListener("click", () => {
        activeCritKey = card.dataset.switchToSheet;
        setViewMode("classic");
      });
    });

    // 10. Image Preview Lightbox
    container.querySelectorAll("[data-preview-img]").forEach(imgEl => {
      imgEl.addEventListener("click", () => {
        document.getElementById("lightboxImg").src = imgEl.dataset.previewImg;
        document.getElementById("lightboxDialog").showModal();
      });
    });

    // 11. Open Visual Guide Dialog
    const btnOpenGuideInline = container.querySelector("#btnOpenGuideInline");
    if (btnOpenGuideInline) {
      btnOpenGuideInline.addEventListener("click", () => {
        const guideDlg = document.getElementById("guideDialog");
        if (guideDlg) guideDlg.showModal();
      });
    }
  }

  function assignOrAddSlidePoint(critKey, slideNum) {
    const lesson = getCurrentLesson();
    const actor = getReviewActor() || currentUser;
    const rev = getOrCreateReview(lesson.id, actor.id, actor.name);
    const cData = rev.criteria[critKey];
    const points = ensureCriterionPoints(cData);
    let targetIdx = activePointIdxByCrit[critKey] || 0;
    if (targetIdx >= points.length) targetIdx = points.length - 1;

    const currentPt = points[targetIdx];
    if (currentPt && !currentPt.text.trim() && (!currentPt.images || currentPt.images.length === 0)) {
      // Current point is empty -> assign Slide N to it directly
      currentPt.slide = String(slideNum);
    } else {
      // Current point already has content -> create a new point for Slide N
      const newPt = createEmptyPoint(String(slideNum));
      points.push(newPt);
      targetIdx = points.length - 1;
      activePointIdxByCrit[critKey] = targetIdx;
    }

    syncCriterionSummaryFromPoints(cData);
    rev.updatedAt = new Date().toISOString();
    triggerAutoSave();
    renderCriteriaForm({ critKey, pointIdx: targetIdx });
    updateQuickBarTargetLabel();
  }

  function compressImageFile(file) {
    return new Promise(resolve => {
      const reader = new FileReader();
      reader.onload = ev => {
        const img = new Image();
        img.onload = () => {
          const maxW = 960;
          const scale = img.width > maxW ? maxW / img.width : 1;
          const off = document.createElement("canvas");
          off.width = Math.round(img.width * scale);
          off.height = Math.round(img.height * scale);
          const octx = off.getContext("2d");
          octx.drawImage(img, 0, 0, off.width, off.height);
          resolve(off.toDataURL("image/jpeg", 0.82));
        };
        img.src = ev.target.result;
      };
      reader.readAsDataURL(file);
    });
  }

  async function handleManualSave() {
    const btn = document.getElementById("btnManualSave");
    const saveText = document.getElementById("saveText");

    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `Đang lưu...`;
    }

    triggerAutoSave(true, false);
    if (currentUser && currentUser.role !== "btv" && !isAdminView && !isAdminPreviewingBtv) {
      const l = getCurrentLesson();
      logUserActivity("manual_save", "Bấm lưu dữ liệu thủ công", l ? `${l.code} — ${l.title}` : "", l ? l.code : "", { asTeacherActor: true });
    }

    setTimeout(() => {
      const nowStr = new Date().toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `Đã lưu thành công!`;
        btn.classList.add("saved-highlight");
        setTimeout(() => {
          btn.innerHTML = `Lưu dữ liệu`;
          btn.classList.remove("saved-highlight");
        }, 2500);
      }
      if (saveText) {
        saveText.textContent = `Đã lưu lúc ${nowStr}`;
      }
    }, 400);
  }

  const btnManualSave = document.getElementById("btnManualSave");
  if (btnManualSave) {
    btnManualSave.addEventListener("click", handleManualSave);
  }

  const btnTopSave = document.getElementById("btnTopSave");
  if (btnTopSave) {
    btnTopSave.addEventListener("click", handleManualSave);
  }

  const btnSubmitReview = document.getElementById("btnSubmitReview");
  if (btnSubmitReview) {
    btnSubmitReview.addEventListener("click", () => {
      const lesson = getCurrentLesson();
      const actor = getReviewActor() || currentUser;
    const rev = getOrCreateReview(lesson.id, actor.id, actor.name);
      rev.status = "submitted";
      rev.updatedAt = new Date().toISOString();
      triggerAutoSave(true);
      if (currentUser && currentUser.role !== "btv" && !isAdminView && !isAdminPreviewingBtv && lesson) {
        logUserActivity("submit_review", "Nộp hoàn tất nhận xét", `${lesson.code} — ${lesson.title}`, lesson.code, { asTeacherActor: true });
      }
      renderCriteriaForm();
    });
  }

  function clearBtvUrlParam() {
    try {
      const url = new URL(window.location.href);
      let changed = false;
      ["role", "view"].forEach(k => {
        if (url.searchParams.has(k)) {
          url.searchParams.delete(k);
          changed = true;
        }
      });
      if (changed) {
        window.history.replaceState({}, "", url.pathname + (url.search ? url.search : "") + url.hash);
      }
    } catch (e) {}
  }

  function getBtvViewerProfile() {
    let profile = null;
    try {
      const raw = localStorage.getItem(BTV_VIEWER_STORAGE_KEY);
      if (raw) profile = JSON.parse(raw);
    } catch (e) {}
    if (!profile || typeof profile !== "object") profile = {};
    if (!profile.viewerId) {
      profile.viewerId = "v_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7);
    }
    if (!Array.isArray(profile.viewedSheets)) profile.viewedSheets = [];
    if (typeof profile.visitCount !== "number") profile.visitCount = 0;
    if (!profile.firstSeenAt) profile.firstSeenAt = new Date().toISOString();
    try {
      localStorage.setItem(BTV_VIEWER_STORAGE_KEY, JSON.stringify(profile));
    } catch (e) {}
    return profile;
  }

  function saveBtvViewerProfile(profile) {
    try {
      localStorage.setItem(BTV_VIEWER_STORAGE_KEY, JSON.stringify(profile));
    } catch (e) {}
  }

  function ensureActiveBtvSession(profile, nowIso, deviceLabel) {
    if (!profile) return null;
    if (!Array.isArray(profile.recentSessions)) profile.recentSessions = [];
    const nowMs = Date.parse(nowIso) || Date.now();
    let activeSid = "";
    try {
      activeSid = sessionStorage.getItem(BTV_TAB_SESSION_KEY) || "";
    } catch (e) {}

    let sess = activeSid ? profile.recentSessions.find(s => s && s.sessionId === activeSid) : null;
    if (sess) {
      const lastMs = Date.parse(sess.lastSeenAt || sess.startedAt || "") || 0;
      if (lastMs && (nowMs - lastMs) > BTV_SESSION_IDLE_RESET_MS) {
        sess = null;
      }
    }

    if (!sess) {
      sess = {
        sessionId: "bs_" + nowMs.toString(36) + "_" + Math.random().toString(36).slice(2, 5),
        startedAt: nowIso,
        lastSeenAt: nowIso,
        isOnline: true,
        deviceLabel: deviceLabel || profile.deviceLabel || "",
        viewedSheets: [],
        comparedLessons: [],
        zoomedCount: 0,
        downloads: []
      };
      profile.recentSessions.unshift(sess);
      if (profile.recentSessions.length > 30) {
        profile.recentSessions = profile.recentSessions.slice(0, 30);
      }
      try {
        sessionStorage.setItem(BTV_TAB_SESSION_KEY, sess.sessionId);
      } catch (e) {}
    }

    if (deviceLabel && !sess.deviceLabel) sess.deviceLabel = deviceLabel;
    if (!Array.isArray(sess.viewedSheets)) sess.viewedSheets = [];
    if (!Array.isArray(sess.comparedLessons)) sess.comparedLessons = [];
    if (typeof sess.zoomedCount !== "number") sess.zoomedCount = 0;
    if (!Array.isArray(sess.downloads)) sess.downloads = [];
    return sess;
  }

  function updateCurrentBtvSession(patch = {}) {
    if (!currentUser || currentUser.role !== "btv") return;
    const profile = getBtvViewerProfile();
    if (!profile.name || !profile.name.trim()) return;
    const nowIso = new Date().toISOString();
    const deviceLabel = getCompactDeviceLabel();
    const sess = ensureActiveBtvSession(profile, nowIso, deviceLabel);
    if (!sess) return;

    sess.lastSeenAt = nowIso;
    if (patch.isOnline !== undefined) sess.isOnline = Boolean(patch.isOnline);
    if (patch.sheetName && !sess.viewedSheets.includes(patch.sheetName)) {
      sess.viewedSheets.push(patch.sheetName);
    }
    if (patch.comparedLesson && !sess.comparedLessons.includes(patch.comparedLesson)) {
      sess.comparedLessons.push(patch.comparedLesson);
    }
    if (patch.zoomedDelta) {
      sess.zoomedCount = (sess.zoomedCount || 0) + Number(patch.zoomedDelta);
    }
    if (patch.downloadFile) {
      sess.downloads.push({ file: patch.downloadFile, at: nowIso });
    }
    saveBtvViewerProfile(profile);
  }

  function sendBtvHeartbeat(isOnline = true, useKeepalive = false) {
    if (!currentUser || currentUser.role !== "btv") return;
    const profile = getBtvViewerProfile();
    if (!profile.name || !profile.name.trim()) return;

    const reports = db.synthesis_reports || [];
    const currentSheet = reports[activeBtvSheetIdx];
    const cleanLessonCode = currentSheet ? cleanDisplayLessonCode(currentSheet.lessonCode || currentSheet.lesson_code || "") : "";
    const currentSheetName = btvSubTabMode === "compare" && cleanLessonCode
      ? `Bài ${cleanLessonCode} (So sánh phiên bản)`
      : (currentSheet ? (currentSheet.sheet_name || currentSheet.lessonCode || "") : "");
    if (currentSheet && (currentSheet.sheet_name || currentSheet.lessonCode)) {
      const sheetTag = currentSheet.sheet_name || currentSheet.lessonCode;
      if (btvSubTabMode !== "compare" && !profile.viewedSheets.includes(sheetTag)) {
        profile.viewedSheets.push(sheetTag);
      }
    }
    const nowIso = new Date().toISOString();
    profile.lastSeenAt = nowIso;
    const deviceLabel = getCompactDeviceLabel();
    if (deviceLabel) profile.deviceLabel = deviceLabel;

    const sess = ensureActiveBtvSession(profile, nowIso, deviceLabel);
    if (sess) {
      sess.lastSeenAt = nowIso;
      sess.isOnline = Boolean(isOnline);
      if (btvSubTabMode === "compare" && cleanLessonCode) {
        if (!sess.comparedLessons.includes(cleanLessonCode)) {
          sess.comparedLessons.push(cleanLessonCode);
        }
      } else if (currentSheet && (currentSheet.sheet_name || currentSheet.lessonCode)) {
        const sTag = currentSheet.sheet_name || currentSheet.lessonCode;
        if (!sess.viewedSheets.includes(sTag)) {
          sess.viewedSheets.push(sTag);
        }
      }
    }

    saveBtvViewerProfile(profile);

    const rowPayload = [{
      id: `${BTV_PRESENCE_PREFIX}${profile.viewerId}`,
      payload: {
        type: "btv_presence",
        viewerId: profile.viewerId,
        name: profile.name.trim(),
        deviceLabel: profile.deviceLabel || deviceLabel || "",
        currentSheet: currentSheetName,
        viewedSheets: profile.viewedSheets,
        visitCount: profile.visitCount || 1,
        firstSeenAt: profile.firstSeenAt || nowIso,
        lastSeenAt: nowIso,
        isOnline: Boolean(isOnline),
        recentSessions: Array.isArray(profile.recentSessions) ? profile.recentSessions.slice(0, 25) : []
      },
      updated_at: nowIso
    }];

    const fireHeartbeat = (tok) => {
      if (!tok) return;
      fetch(`${NEON_DATA_API_URL}/${CLOUD_TABLE}?on_conflict=id`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${tok}`,
          "Content-Type": "application/json",
          "Prefer": "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify(rowPayload),
        keepalive: Boolean(useKeepalive)
      }).catch(() => {});
    };

    try {
      if (neonAnonToken && Date.now() < (neonTokenExpMs - 15000)) {
        fireHeartbeat(neonAnonToken);
      } else {
        getNeonBearerToken(false).then(fireHeartbeat).catch(() => {});
      }
    } catch (e) {}
  }

  function ensureBtvViewerIdentifiedAndStartHeartbeat() {
    if (!currentUser || currentUser.role !== "btv") return;
    const profile = getBtvViewerProfile();

    const startTracking = (justEnteredName = false) => {
      if (!isBtvVisitCountedThisLoad) {
        profile.visitCount = (profile.visitCount || 0) + 1;
        saveBtvViewerProfile(profile);
        isBtvVisitCountedThisLoad = true;
      }
      renderTopBar();
      sendBtvHeartbeat(true);
      if (!isBtvSessionEnterLogged) {
        isBtvSessionEnterLogged = true;
        try {
          const sesKey = `novastars_btv_enter_logged_${profile.viewerId}`;
          if (justEnteredName || !sessionStorage.getItem(sesKey)) {
            sessionStorage.setItem(sesKey, "1");
            const curSheet = (db.synthesis_reports || [])[activeBtvSheetIdx];
            const sheetLabel = curSheet ? (curSheet.sheet_name || curSheet.lessonCode || "") : "";
            const cCode = curSheet ? cleanDisplayLessonCode(curSheet.lessonCode || curSheet.lesson_code || "") : "";
            logUserActivity("btv_enter", "Mở xem Báo cáo BTV", sheetLabel ? `Đang mở: ${sheetLabel} (Lần thứ ${profile.visitCount || 1})` : `Lần truy cập thứ ${profile.visitCount || 1}`, cCode, { skipHeartbeat: true });
          }
        } catch (e) {}
      }
      if (!btvHeartbeatTimer) {
        btvHeartbeatTimer = setInterval(() => {
          if (currentUser && currentUser.role === "btv" && document.visibilityState === "visible") {
            sendBtvHeartbeat(true);
          }
        }, BTV_HEARTBEAT_INTERVAL_MS);
      }
    };

    if (profile.name && profile.name.trim()) {
      startTracking(false);
      return;
    }

    const dlg = document.getElementById("btvNameDialog");
    const form = document.getElementById("btvNameForm");
    const inp = document.getElementById("btvViewerNameInput");
    const err = document.getElementById("btvNameErrorMsg");
    if (!dlg || !form || !inp) return;

    if (!dlg.dataset.bound) {
      dlg.dataset.bound = "1";
      dlg.addEventListener("cancel", (e) => {
        const cur = getBtvViewerProfile();
        if (!cur.name || !cur.name.trim()) {
          e.preventDefault();
        }
      });
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const entered = inp.value.trim();
        if (!entered) {
          if (err) err.style.display = "block";
          inp.focus();
          return;
        }
        if (err) err.style.display = "none";
        const cur = getBtvViewerProfile();
        cur.name = entered;
        saveBtvViewerProfile(cur);
        dlg.close();
        ensureBtvViewerIdentifiedAndStartHeartbeat();
      });
    }

    if (!dlg.open) {
      inp.value = "";
      dlg.showModal();
      setTimeout(() => inp.focus(), 50);
    }
  }

  function isViewerOnline(rec) {
    if (!rec || rec.isOnline === false) return false;
    const ts = new Date(rec.lastSeenAt || rec.updatedAt || 0).getTime();
    if (!ts || Number.isNaN(ts)) return false;
    return (Date.now() - ts) <= BTV_ONLINE_TTL_MS;
  }

  function formatPresenceTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())} · ${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
  }

  function renderBtvPresenceMonitor() {
    if (!hasAdminPrivilege(currentUser)) return;
    const strip = document.getElementById("adminBtvPresenceStrip");
    if (strip) strip.classList.add("hidden");
    const panel = document.getElementById("btvPresencePanel");

    const sorted = [...(btvPresenceRecords || [])].sort((a, b) => {
      const aOn = isViewerOnline(a) ? 1 : 0;
      const bOn = isViewerOnline(b) ? 1 : 0;
      if (bOn !== aOn) return bOn - aOn;
      return new Date(b.lastSeenAt || b.updatedAt || 0).getTime() - new Date(a.lastSeenAt || a.updatedAt || 0).getTime();
    });

    const onlineList = sorted.filter(isViewerOnline);

    if (panel) {
      const rowsHtml = sorted.length === 0
        ? `<tr><td colspan="6" style="text-align:center;color:#64748B;padding:12px;">Chưa có Biên tập viên nào mở link BTV. Khi BTV mở link <code>?role=btv</code> và nhập tên, thông tin sẽ hiển thị trực tiếp tại đây.</td></tr>`
        : sorted.map((v, idx) => {
          const online = isViewerOnline(v);
          const statusHtml = online
            ? `<span class="btv-status-badge online">Đang xem</span>`
            : `<span class="btv-status-badge offline">Đã thoát</span>`;
          const historyTags = (Array.isArray(v.viewedSheets) ? v.viewedSheets : [])
            .map(s => `<span class="btv-sheet-history-tag">${escapeHtml(s)}</span>`)
            .join("") || `<span style="color:#94A3B8;">—</span>`;
          const shortCode = formatShortViewerId(v.viewerId);
          const deviceMeta = [shortCode ? `Mã ${shortCode}` : "", v.deviceLabel || ""].filter(Boolean).join(" · ");
          return `
            <tr>
              <td style="text-align:center;font-weight:700;color:#64748B;">${idx + 1}</td>
              <td>
                <strong>${escapeHtml(v.name || "Ẩn danh")}</strong>
                ${deviceMeta ? `<div style="font-size:11px;color:#64748B;margin-top:2px;">${escapeHtml(deviceMeta)}</div>` : ""}
              </td>
              <td>${statusHtml}</td>
              <td>${v.currentSheet ? `<strong>${escapeHtml(v.currentSheet)}</strong>` : "—"}</td>
              <td>${historyTags}</td>
              <td style="white-space:nowrap;">${v.visitCount || 1} lượt · <span style="color:#64748B;">${formatPresenceTime(v.lastSeenAt || v.updatedAt)}</span></td>
            </tr>
          `;
        }).join("");

      const onlinePreview = onlineList.length > 0
        ? `(${onlineList.map(v => escapeHtml(v.name)).join(", ")})`
        : "";

      panel.innerHTML = `
        <div class="btv-presence-head" style="margin-bottom:${isBtvPresenceExpanded ? "10px" : "0"};cursor:pointer;" id="btvPresenceToggleHead">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="btv-live-dot${onlineList.length === 0 ? " idle" : ""}"></span>
            <strong style="font-size:13px;color:#0F172A;">Theo dõi người xem trang BTV:</strong>
            <span style="font-size:12.5px;color:#065F46;font-weight:700;">${onlineList.length} đang online ${onlinePreview}</span>
            <span style="font-size:12px;color:#64748B;">· ${sorted.length} người đã từng mở</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            <button type="button" class="btn-secondary" id="btnRefreshBtvPresence" style="padding:4px 9px;font-size:11.5px;">
              Làm mới
            </button>
            <button type="button" class="btn-secondary" id="btnTogglePresenceBody" style="padding:4px 10px;font-size:11.5px;">
              ${isBtvPresenceExpanded ? "▴ Thu gọn" : "▾ Xem danh sách"}
            </button>
          </div>
        </div>
        <div class="table-responsive${isBtvPresenceExpanded ? "" : " hidden"}" id="btvPresenceTableWrap">
          <table class="btv-presence-table">
            <thead>
              <tr>
                <th style="width:42px;text-align:center;">#</th>
                <th>Tên người xem</th>
                <th style="width:118px;">Trạng thái</th>
                <th>Đang mở bài</th>
                <th>Các bài đã xem</th>
                <th style="width:165px;">Lượt &amp; Lần cuối</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      `;

      const toggleFn = (e) => {
        if (e && e.target && e.target.closest("#btnRefreshBtvPresence")) return;
        isBtvPresenceExpanded = !isBtvPresenceExpanded;
        renderBtvPresenceMonitor();
      };
      const headEl = document.getElementById("btvPresenceToggleHead");
      if (headEl) headEl.onclick = toggleFn;

      const btnRef = document.getElementById("btnRefreshBtvPresence");
      if (btnRef) {
        btnRef.onclick = async (e) => {
          e.stopPropagation();
          btnRef.disabled = true;
          btnRef.textContent = "...";
          await fetchCloudDb(false);
          renderBtvPresenceMonitor();
        };
      }
    }
  }

  function formatBtvBullets(txt) {
    if (!txt) return "";
    const lines = String(txt).split("\n").filter(l => l.trim().length > 0);
    if (!lines.length) return "";
    return `<ul class="btv-text-bullet">${lines.map(l => {
      const clean = l.replace(/^[•\-\*]\s*/, "");
      return `<li>${escapeHtml(clean)}</li>`;
    }).join("")}</ul>`;
  }

  function renderVersionComparisonInto(containerEl, rawLessonCode) {
    if (!containerEl) return;
    const cleanCode = cleanDisplayLessonCode(rawLessonCode || "");
    const allComp = (db && db.version_comparisons && typeof db.version_comparisons === "object")
      ? db.version_comparisons
      : ((window.INITIAL_APP_DATA && window.INITIAL_APP_DATA.version_comparisons) || {});
    const compData = allComp[cleanCode];

    if (!compData || !Array.isArray(compData.transitions) || compData.transitions.length === 0) {
      containerEl.innerHTML = `
        <div style="padding:28px;text-align:center;color:#64748B;background:#F8FAFC;border-radius:12px;border:1.5px dashed #CBD5E1;">
          Chưa có bảng so sánh phiên bản cho Bài ${escapeHtml(cleanCode || rawLessonCode || "")}.
        </div>
      `;
      return;
    }

    const blocksHtml = compData.transitions.map(tr => {
      const allItems = (Array.isArray(tr.items) ? tr.items : []).filter(i => i.status === "done" || i.status === "pending");
      const doneItems = allItems.filter(i => i.status === "done");
      const pendingItems = allItems.filter(i => i.status === "pending");
      const fromColLabel = tr.fromVersionLabel || "Tháng 11/2026";
      const toColLabel = tr.toVersionLabel || tr.dateLabel || "04/12/2026";

      const buildGroupRows = (groupList, statusKey, statusLabel) => {
        if (groupList.length === 0) {
          return `
            <tr class="compare-row-${statusKey} btv-group-first btv-group-last">
              <td class="compare-group-cell ${statusKey}">
                <span class="compare-status-badge ${statusKey}">${statusLabel}</span>
              </td>
              <td colspan="2" style="color:#64748B;font-style:italic;">Không có mục nào.</td>
            </tr>
          `;
        }
        const span = groupList.length;
        return groupList.map((item, idx) => {
          const isFirst = idx === 0;
          const isLast = idx === span - 1;
          const rowCls = `compare-row-${statusKey} ${isFirst ? "btv-group-first" : "btv-group-sub"}${isLast ? " btv-group-last" : ""}`;
          const groupCol = isFirst
            ? `<td rowspan="${span}" class="compare-group-cell ${statusKey}">
                 <span class="compare-status-badge ${statusKey}">${statusLabel}</span>
               </td>`
            : "";
          return `
            <tr class="${rowCls}">
              ${groupCol}
              <td>${escapeHtml(item.v1Point || "")}</td>
              <td>${escapeHtml(item.v2State || "")}</td>
            </tr>
          `;
        }).join("");
      };

      const rowsHtml = buildGroupRows(doneItems, "done", "Đã sửa") + buildGroupRows(pendingItems, "pending", "Chưa sửa");

      return `
        <div class="btv-compare-block">
          <div class="btv-compare-head">
            <div class="btv-compare-title-wrap">
              <h3 class="btv-compare-title">${escapeHtml(tr.title || `${fromColLabel} → ${toColLabel}`)}</h3>
            </div>
            <div class="btv-compare-stats">
              <span class="compare-stat-chip done">Đã sửa: ${doneItems.length}</span>
              <span class="compare-stat-chip pending">Chưa sửa: ${pendingItems.length}</span>
            </div>
          </div>
          <div class="table-responsive">
            <table class="btv-compare-table">
              <thead>
                <tr>
                  <th style="width:130px;"></th>
                  <th style="width:43%;">${escapeHtml(fromColLabel)}</th>
                  <th style="width:45%;">${escapeHtml(toColLabel)}</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
          <div class="btv-compare-note-bar">
            <span>Đây là bảng so sánh do AI làm để BTV đối chiếu nhanh giữa các phiên bản. Thông tin trong bảng này không phải ý kiến chuyên môn từ GV.</span>
          </div>
        </div>
      `;
    }).join("");

    containerEl.innerHTML = blocksHtml;
  }

  function renderBtvSpreadsheet() {
    const btnBackAdmin = document.getElementById("btnBackToAdminFromBtv");
    if (btnBackAdmin) {
      const canReturnAdmin = Boolean(hasAdminPrivilege(currentUser) && isAdminPreviewingBtv);
      btnBackAdmin.classList.toggle("hidden", !canReturnAdmin);
      btnBackAdmin.onclick = () => {
        isAdminPreviewingBtv = false;
        isAdminView = true;
        activeAdminTab = "synthesis";
        clearBtvUrlParam();
        renderAll();
      };
    }

    const reports = db.synthesis_reports || [];
    if (!reports.length) return;

    if (activeBtvSheetIdx < 0 || activeBtvSheetIdx >= reports.length) {
      activeBtvSheetIdx = 0;
    }

    const currentSheet = reports[activeBtvSheetIdx];
    // Phương án 2 cho BTV: Chỉ hiển thị 5 tab Bài cố định ở trên + Lịch sử các đợt ngày nhận xét bên trong từng bài
    const lessonGroupMap = new Map();
    reports.forEach((sheet, idx) => {
      const cleanCode = cleanDisplayLessonCode(sheet.lessonCode || sheet.lesson_code || "");
      const m = cleanCode || (String(sheet.sheet_name || "").match(/(\d+\.\d+\.CL)/i) || [])[1] || sheet.sheet_name || `Bài ${idx + 1}`;
      const groupKey = m;
      if (!lessonGroupMap.has(groupKey)) {
        lessonGroupMap.set(groupKey, { cleanCode: m, orderKey: extractOrderKey(sheet), sheets: [] });
      }
      lessonGroupMap.get(groupKey).sheets.push({ sheet, idx });
    });

    const lessonGroups = Array.from(lessonGroupMap.values()).sort((a, b) => a.orderKey - b.orderKey);
    const activeGroup = lessonGroups.find(g => g.sheets.some(item => item.idx === activeBtvSheetIdx)) || lessonGroups[0];
    const currentPeriodLabel = extractSheetPeriodLabel(currentSheet);

    const btnDl = document.getElementById("btnBtvDownloadExcel");
    if (btnDl) {
      btnDl.textContent = `Tải file Excel (${currentPeriodLabel})`;
      btnDl.title = `Tải file Excel (.xlsx) gồm 5 sheet của cả 5 bài — Đợt ${currentPeriodLabel} (kèm ảnh dẫn chứng)`;
    }

    const mainTitleEl = document.getElementById("btvLessonMainTitle");
    const subTitleEl = document.getElementById("btvLessonSubtitle");
    if (btvSubTabMode === "compare" && activeGroup) {
      const compMeta = (db.version_comparisons || {})[activeGroup.cleanCode];
      if (mainTitleEl) {
        mainTitleEl.textContent = `SO SÁNH CÁC PHIÊN BẢN — BÀI ${activeGroup.cleanCode}: ${String((compMeta && compMeta.lessonTitle) || "").toUpperCase()}`;
      }
      if (subTitleEl) {
        subTitleEl.textContent = "Đây là bảng so sánh do AI làm để BTV đối chiếu nhanh giữa các phiên bản. Thông tin trong bảng này không phải ý kiến chuyên môn từ GV.";
      }
    } else {
      if (mainTitleEl) mainTitleEl.textContent = currentSheet.title || "Báo cáo tổng hợp";
      if (subTitleEl) subTitleEl.textContent = currentSheet.subtitle || "";
    }

    // 1. Render 5 Fixed Lesson Tabs
    const tabsBar = document.getElementById("btvSheetTabsBar");
    if (tabsBar) {
      tabsBar.innerHTML = "";
      lessonGroups.forEach(grp => {
        const isAct = activeGroup && grp.cleanCode === activeGroup.cleanCode;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btv-sheet-tab" + (isAct ? " active" : "");
        btn.innerHTML = `Bài ${escapeHtml(grp.cleanCode)}`;
        btn.addEventListener("click", () => {
          const samePeriod = grp.sheets.find(item => extractSheetPeriodLabel(item.sheet) === currentPeriodLabel);
          const nextItem = samePeriod || grp.sheets[0];
          if (nextItem) {
            const changedLesson = activeGroup ? activeGroup.cleanCode !== grp.cleanCode : (activeBtvSheetIdx !== nextItem.idx);
            activeBtvSheetIdx = nextItem.idx;
            renderBtvSpreadsheet();
            sendBtvHeartbeat(true);
            if (changedLesson && currentUser && currentUser.role === "btv") {
              if (btvSubTabMode === "compare") {
                logUserActivity("btv_view_compare", "Xem So sánh phiên bản", `Bài ${grp.cleanCode}`, grp.cleanCode, { skipHeartbeat: true });
              } else {
                logUserActivity("btv_view_sheet", "Xem báo cáo bài giảng", nextItem.sheet.sheet_name || nextItem.sheet.title || "", grp.cleanCode, { skipHeartbeat: true });
              }
            }
          }
        });
        tabsBar.appendChild(btn);
      });
    }

    // 2. Render Inline Period Timeline + Single Version Comparison Tab inside the selected Lesson Card
    const timelineBar = document.getElementById("btvPeriodTimelineBar");
    if (timelineBar && activeGroup) {
      const pillsHtml = activeGroup.sheets.map((item, sPos) => {
        const pLabel = extractSheetPeriodLabel(item.sheet);
        const isCurrent = btvSubTabMode === "report" && item.idx === activeBtvSheetIdx;
        const badgePrefix = "";
        return `
          <button type="button" class="btv-period-pill${isCurrent ? " active" : ""}" data-btv-sheet-idx="${item.idx}">
            ${badgePrefix}${escapeHtml(pLabel)}
          </button>
        `;
      }).join("");

      const isCompareActive = btvSubTabMode === "compare";
      const comparePillHtml = `
        <button type="button" class="btv-period-pill${isCompareActive ? " active" : ""}" id="btnBtvCompareTab">
          So sánh phiên bản
        </button>
      `;

      timelineBar.innerHTML = `
        <div class="btv-period-timeline-left">
          <div class="btv-period-pills" role="tablist" aria-label="Các lần nhận xét và so sánh phiên bản của bài này">${pillsHtml}${comparePillHtml}</div>
        </div>
      `;

      timelineBar.querySelectorAll("[data-btv-sheet-idx]").forEach(btn => {
        btn.addEventListener("click", () => {
          const nextIdx = Number(btn.getAttribute("data-btv-sheet-idx"));
          const changed = btvSubTabMode !== "report" || activeBtvSheetIdx !== nextIdx;
          btvSubTabMode = "report";
          activeBtvSheetIdx = nextIdx;
          renderBtvSpreadsheet();
          sendBtvHeartbeat(true);
          if (changed && currentUser && currentUser.role === "btv") {
            const targetSheet = reports[nextIdx];
            logUserActivity("btv_switch_period", "Chuyển mốc nhận xét đối chiếu", targetSheet ? (targetSheet.sheet_name || extractSheetPeriodLabel(targetSheet)) : "", activeGroup.cleanCode, { skipHeartbeat: true });
          }
        });
      });

      const btnCompare = document.getElementById("btnBtvCompareTab");
      if (btnCompare) {
        btnCompare.addEventListener("click", () => {
          const changed = btvSubTabMode !== "compare";
          btvSubTabMode = "compare";
          renderBtvSpreadsheet();
          sendBtvHeartbeat(true);
          if (changed && currentUser && currentUser.role === "btv") {
            logUserActivity("btv_view_compare", "Xem So sánh phiên bản", `Bài ${activeGroup.cleanCode}`, activeGroup.cleanCode, { skipHeartbeat: true });
          }
        });
      }
    }

    const excelWrap = document.getElementById("btvExcelTableWrap");
    const compareView = document.getElementById("btvVersionCompareView");
    if (btvSubTabMode === "compare") {
      if (excelWrap) excelWrap.classList.add("hidden");
      if (compareView) {
        compareView.classList.remove("hidden");
        renderVersionComparisonInto(compareView, activeGroup ? activeGroup.cleanCode : "");
      }
      return;
    } else {
      if (excelWrap) excelWrap.classList.remove("hidden");
      if (compareView) compareView.classList.add("hidden");
    }

    // Render Table Rows
    const tbody = document.getElementById("btvExcelTableBody");
    if (tbody) {
      tbody.innerHTML = "";
      (currentSheet.rows || []).forEach((row, rowIdx) => {
        const items = (Array.isArray(row.items) && row.items.length > 0)
          ? row.items.filter(it => String((it && it.nhan_xet) || "").trim().length > 0 || String((it && it.img) || "").trim().length > 0)
          : null;
        const hasFlatText = String(row.nhan_xet || "").trim().length > 0;
        if ((!items || items.length === 0) && !hasFlatText) {
          return;
        }
        const critClass = `c${row.stt}`;

        const resolveImgUrl = (raw) => {
          const v = String(raw || "").trim();
          if (!v) return "";
          return /^(data:|https?:|\/|data\/)/i.test(v) ? v : `data/slide_imgs/${escapeHtml(v)}`;
        };

        const renderImgCell = (rawImg, subCaption, lightboxTitle) => {
          const imgSrc = resolveImgUrl(rawImg);
          if (!imgSrc) {
            return `<div style="padding:18px 10px;border:1.5px dashed #CBD5E1;border-radius:8px;color:#64748B;font-size:12px;background:#F8FAFC;">Chưa gắn ảnh dẫn chứng</div>`;
          }
          return `
            <div class="btv-thumb-wrap">
              <img src="${escapeHtml(imgSrc)}" alt="${escapeHtml(subCaption || row.tieu_chi)}" class="btv-slide-thumb" data-full-src="${escapeHtml(imgSrc)}" data-title="${escapeHtml(lightboxTitle)}">
              ${subCaption ? `<span class="btv-slide-cap">${escapeHtml(subCaption)}</span>` : ""}
              <span class="btv-thumb-hint">Bấm ảnh để phóng to</span>
            </div>
          `;
        };

        if (items && items.length > 0) {
          const span = items.length;
          items.forEach((item, idx) => {
            const tr = document.createElement("tr");
            const isFirst = idx === 0;
            const isLast = idx === span - 1;
            tr.className = `btv-row-${critClass} ${isFirst ? "btv-group-first" : "btv-group-sub"}${isLast ? " btv-group-last" : ""}`;

            const mergedCols = isFirst
              ? `<td rowspan="${span}" class="btv-merged-stt">${escapeHtml(row.stt)}</td>
                 <td rowspan="${span}" class="cell-crit btv-merged-crit">
                   <span class="btv-crit-badge ${critClass}">${escapeHtml(row.tieu_chi)}</span>
                 </td>`
              : "";

            const lbTitle = `${currentSheet.sheet_name} — ${row.tieu_chi}${item.caption ? " (" + item.caption + ")" : ""}`;
            tr.innerHTML = `
              ${mergedCols}
              <td>${formatBtvBullets(item.nhan_xet)}</td>
              <td>${formatBtvBullets(item.dan_chung)}</td>
              <td style="text-align: center;">
                ${renderImgCell(item.img, item.caption || "", lbTitle)}
              </td>
            `;
            tbody.appendChild(tr);
          });
        } else {
          const tr = document.createElement("tr");
          tr.className = `btv-row-${critClass} btv-group-first btv-group-last${rowIdx === 0 ? "" : ""}`;
          tr.innerHTML = `
            <td style="text-align: center; font-weight: 800; font-family: var(--font-mono); font-size: 14px;">${escapeHtml(row.stt)}</td>
            <td class="cell-crit">
              <span class="btv-crit-badge ${critClass}">${escapeHtml(row.tieu_chi)}</span>
            </td>
            <td>${formatBtvBullets(row.nhan_xet)}</td>
            <td>${formatBtvBullets(row.dan_chung)}</td>
            <td style="text-align: center;">
              ${renderImgCell(row.img, "", `${currentSheet.sheet_name} — ${row.tieu_chi}`)}
            </td>
          `;
          tbody.appendChild(tr);
        }
      });

      tbody.querySelectorAll(".btv-slide-thumb").forEach(img => {
        img.addEventListener("click", () => {
          if (currentUser && currentUser.role === "btv") {
            const code = activeGroup ? activeGroup.cleanCode : "";
            updateCurrentBtvSession({ zoomedDelta: 1 });
            logUserActivity("btv_zoom_slide", "Phóng to ảnh slide dẫn chứng", img.dataset.title || "", code, { skipHeartbeat: false });
          }
          openImageLightbox(img.dataset.fullSrc, img.dataset.title);
        });
      });
    }
  }

  function openImageLightbox(src, title) {
    const dialog = document.getElementById("imageLightboxDialog");
    const imgEl = document.getElementById("lightboxImage");
    const titleEl = document.getElementById("lightboxTitle");
    if (!dialog || !imgEl) return;

    imgEl.src = src;
    if (titleEl) titleEl.textContent = title || "Ảnh minh họa slide dẫn chứng";
    dialog.showModal();
  }

  function findTeacherLessonReview(teacher, lessonId) {
    if (!teacher || !db.reviews) return null;
    return db.reviews.find(rev => rev.lessonId === lessonId && (
      rev.teacherId === teacher.id ||
      (rev.teacherName && teacher.name && (
        rev.teacherName.trim().toLowerCase() === teacher.name.trim().toLowerCase() ||
        rev.teacherName.toLowerCase().includes(teacher.name.toLowerCase()) ||
        teacher.name.toLowerCase().includes(rev.teacherName.toLowerCase())
      ))
    )) || null;
  }

  function hasReviewContent(rev) {
    if (!rev || !rev.criteria) return false;
    return CRITERIA_META.some(cm => {
      const cData = rev.criteria[cm.key];
      if (!cData) return false;
      const pts = ensureCriterionPoints(cData);
      return pts.some(p => (p.text && p.text.trim().length > 0) || (p.images && p.images.length > 0));
    });
  }

  function renderAdminKpiBar() {
    const kpiBar = document.getElementById("adminKpiBar");
    if (!kpiBar) return;

    const teachers = db.teachers || [];
    const lessons = getLessonsForRound(activeRound);
    const totalCells = teachers.length * lessons.length;

    let submittedCells = 0;
    let draftCells = 0;
    const critPointCounts = { ung_y: 0, chua_hieu: 0, cai_tien: 0, kho_khan: 0 };
    const unfinishedByLesson = [];
    let completedLessonsCount = 0;

    lessons.forEach(l => {
      let lessonSubmitted = 0;
      const missingNames = [];
      teachers.forEach(t => {
        const rev = findTeacherLessonReview(t, l.id);
        const hasContent = hasReviewContent(rev);
        if (rev && rev.status === "submitted" && hasContent) {
          submittedCells++;
          lessonSubmitted++;
        } else {
          if (hasContent) draftCells++;
          const shortName = t.name.split(" ").slice(-2).join(" ");
          missingNames.push(`Cô ${shortName}`);
        }
        if (rev && rev.criteria) {
          CRITERIA_META.forEach(cm => {
            const cData = rev.criteria[cm.key];
            if (!cData) return;
            const pts = ensureCriterionPoints(cData).filter(p => (p.text && p.text.trim().length > 0) || (p.images && p.images.length > 0));
            critPointCounts[cm.key] += pts.length;
          });
        }
      });
      if (lessonSubmitted === teachers.length && teachers.length > 0) {
        completedLessonsCount++;
      } else if (missingNames.length > 0) {
        unfinishedByLesson.push(`• Bài ${l.code} (${l.title}): Còn thiếu ${missingNames.join(", ")}`);
      }
    });

    const pct = totalCells > 0 ? Math.round((submittedCells / totalCells) * 100) : 0;
    const totalPoints = Object.values(critPointCounts).reduce((a, b) => a + b, 0);
    const missingCells = Math.max(0, totalCells - submittedCells);
    const btvOnlineList = (btvPresenceRecords || []).filter(isViewerOnline);
    const teacherOnlineCount = (db.teachers || []).filter(t => getEffectiveAccountPresence(t).isOnline).length;
    const totalOnlinePeople = teacherOnlineCount + btvOnlineList.length;
    const openBugsCount = (db.bugReports || []).filter(b => b && b.status !== "resolved").length;

    kpiBar.innerHTML = `
      <div class="kpi-strip-metrics">
        <span class="kpi-pill-item">Đã nộp: <strong>${submittedCells}/${totalCells}</strong> (${pct}% · ${draftCells} nháp)</span>
        <span class="kpi-pill-item">Đủ ${teachers.length} GV: <strong>${completedLessonsCount}/${lessons.length} bài</strong></span>
        <span class="kpi-pill-item">Tổng: <strong>${totalPoints} ý kiến</strong></span>
      </div>
      <div class="kpi-strip-actions">
        ${openBugsCount > 0
          ? `<button type="button" class="kpi-strip-btn bug-alert" id="btnKpiOpenBugs" title="Xem và xử lý báo lỗi từ Giáo viên">Báo lỗi mới (${openBugsCount})</button>`
          : ""}
        ${missingCells > 0
          ? `<button type="button" class="kpi-strip-btn" id="btnKpiCopyMissing" title="Chép danh sách các cô chưa nộp để gửi nhắc nhở">Chép DS thiếu (${missingCells})</button>`
          : `<span style="font-size:12px;color:#059669;font-weight:700;">Đủ 100%</span>`}
        <button type="button" class="kpi-strip-btn${totalOnlinePeople > 0 ? " live" : ""}" id="btnKpiBtvLive" title="Bấm để mở Tab Theo dõi Hoạt động & Online của Giáo viên + BTV">
          ${totalOnlinePeople > 0
            ? `Đang online: ${totalOnlinePeople} (GV: ${teacherOnlineCount} · BTV: ${btvOnlineList.length})`
            : `Hoạt động (${(btvPresenceRecords || []).length} BTV)`}
        </button>
      </div>
    `;

    const btnKpiBugs = document.getElementById("btnKpiOpenBugs");
    if (btnKpiBugs) {
      btnKpiBugs.addEventListener("click", () => {
        activeAdminTab = "bugs";
        renderAdminDashboard();
      });
    }

    const btnBtvLive = document.getElementById("btnKpiBtvLive");
    if (btnBtvLive) {
      btnBtvLive.addEventListener("click", () => {
        activeAdminTab = "activity";
        renderAdminDashboard();
      });
    }

    const btnCopyMissing = document.getElementById("btnKpiCopyMissing");
    if (btnCopyMissing) {
      btnCopyMissing.addEventListener("click", () => {
        const msg = unfinishedByLesson.length > 0
          ? `DANH SÁCH GIÁO VIÊN CHƯA NỘP NHẬN XÉT:\n${unfinishedByLesson.join("\n")}`
          : "Tất cả giáo viên đã nộp đầy đủ 100% các bài giảng!";
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(msg).then(() => {
            const orig = btnCopyMissing.innerHTML;
            btnCopyMissing.innerHTML = "Đã chép danh sách!";
            setTimeout(() => { btnCopyMissing.innerHTML = orig; }, 2200);
          }).catch(() => alert(msg));
        } else {
          alert(msg);
        }
      });
    }
  }

  function findLessonForSynthesisSheet(sheet) {
    if (!sheet || !db.lessons) return null;
    if (sheet.lessonId) {
      const byId = db.lessons.find(l => l.id === sheet.lessonId);
      if (byId) return byId;
    }
    if (sheet.lesson_code) {
      const exact = db.lessons.find(l => l.code === sheet.lesson_code);
      if (exact) return exact;
    }
    const targetRound = isNov2026ArchiveSheet(sheet) ? 1 : 2;
    const roundPool = db.lessons.filter(l => getLessonRound(l) === targetRound);
    const searchPool = roundPool.length > 0 ? roundPool : db.lessons;
    const rawCode = cleanDisplayLessonCode(sheet.lessonCode || "");
    if (rawCode) {
      const byCleanCode = searchPool.find(l => cleanDisplayLessonCode(l.code) === rawCode);
      if (byCleanCode) return byCleanCode;
    }
    const haystack = `${sheet.sheet_name || ""} ${sheet.title || ""}`.toLowerCase();
    return searchPool.find(l => {
      const c = cleanDisplayLessonCode(l.code).toLowerCase();
      return c && haystack.includes(c);
    }) || null;
  }

  function renderSynthesisRawDrawer(currentSheet) {
    const drawer = document.getElementById("synthesisRawDrawer");
    const body = document.getElementById("synthesisRawDrawerBody");
    const btnToggle = document.getElementById("btnToggleRawRef");
    if (!drawer || !body) return;

    drawer.classList.toggle("hidden", !isRawRefDrawerOpen);
    if (btnToggle) btnToggle.classList.toggle("active", isRawRefDrawerOpen);
    if (!isRawRefDrawerOpen || !currentSheet) return;

    const lesson = findLessonForSynthesisSheet(currentSheet);
    if (!lesson) {
      body.innerHTML = `<p style="font-size:12.5px;color:#64748B;">Không tìm thấy bài giảng khớp mã ${escapeHtml(currentSheet.lesson_code || currentSheet.sheet_name || "")}.</p>`;
      return;
    }

    const critBadges = {
      ung_y: { icon: "", label: "Ưng ý", bg: "#ECFDF5", color: "#065F46" },
      chua_hieu: { icon: "", label: "Cần làm rõ", bg: "#FFFBEB", color: "#92400E" },
      cai_tien: { icon: "", label: "Cải tiến", bg: "#FFF1F2", color: "#9D174D" },
      kho_khan: { icon: "", label: "Khó khăn", bg: "#FFE4E6", color: "#881337" }
    };

    let html = `<div style="font-size:12px;color:#475569;font-weight:700;padding-bottom:4px;">Bài ${escapeHtml(lesson.code)}: ${escapeHtml(lesson.title)}</div>`;
    let countCards = 0;

    (db.teachers || []).forEach(t => {
      const rev = findTeacherLessonReview(t, lesson.id);
      if (!rev || !hasReviewContent(rev)) return;

      let ptsHtml = "";
      let totalPts = 0;
      CRITERIA_META.forEach(cm => {
        const cData = rev.criteria[cm.key];
        if (!cData) return;
        const pts = ensureCriterionPoints(cData).filter(p => (p.text && p.text.trim().length > 0) || (p.images && p.images.length > 0));
        const badge = critBadges[cm.key];
        pts.forEach(pt => {
          totalPts++;
          const sChip = pt.slide ? `<span class="slide-tag-chip">Slide ${escapeHtml(pt.slide)}</span>` : `<span class="slide-tag-chip">Chung</span>`;
          ptsHtml += `
            <div class="raw-drawer-pt">
              <span class="raw-drawer-crit-badge" style="background:${badge.bg};color:${badge.color};">${badge.label}</span>
              ${sChip}
              <div style="margin-top:3px;color:#1E293B;">${escapeHtml(pt.text || "(Chỉ có ảnh đính kèm)")}</div>
            </div>
          `;
        });
      });

      if (totalPts > 0) {
        countCards++;
        html += `
          <div class="raw-drawer-teacher-card">
            <div class="raw-drawer-teacher-head">
              <span>Cô ${escapeHtml(t.name)}</span>
              <span style="font-size:11px;color:#64748B;">${totalPts} ý</span>
            </div>
            ${ptsHtml}
          </div>
        `;
      }
    });

    if (countCards === 0) {
      html += `<p style="font-size:12.5px;color:#64748B;">Chưa có giáo viên nào ghi nhận xét cho bài này.</p>`;
    }
    body.innerHTML = html;
  }

  function renderAdminSynthesisEditor() {
    const allReports = db.synthesis_reports || [];
    if (!allReports.length) return;

    const roundReports = getSynthesisReportsForRound(activeRound);
    let currentSheet = allReports[adminSynthesisSheetIdx];
    if (!currentSheet || getSynthesisSheetRound(currentSheet) !== activeRound) {
      currentSheet = roundReports[0] || allReports[0];
      adminSynthesisSheetIdx = Math.max(0, allReports.indexOf(currentSheet));
    }

    // 1. Phương án 1 cho Admin: Chỉ hiển thị đúng 5 bài thuộc Đợt / Phiên bản đang chọn ở thanh trên
    const pillsWrap = document.getElementById("adminSynthesisSheetPills");
    if (pillsWrap) {
      pillsWrap.innerHTML = "";
      roundReports.forEach(sheet => {
        const globalIdx = allReports.indexOf(sheet);
        const pill = document.createElement("button");
        pill.type = "button";
        pill.className = "synthesis-pill" + (globalIdx === adminSynthesisSheetIdx ? " active" : "");
        pill.textContent = `${sheet.sheet_name}`;
        pill.addEventListener("click", () => {
          adminSynthesisSheetIdx = globalIdx;
          renderAdminSynthesisEditor();
        });
        pillsWrap.appendChild(pill);
      });
    }

    // Remove stale inline picker if any
    const oldPicker = document.getElementById("addSynthSheetPicker");
    if (oldPicker) oldPicker.remove();

    // 2. Render rows
    const rowsWrap = document.getElementById("adminSynthesisFormRows");
    if (rowsWrap) {
      rowsWrap.innerHTML = "";
      (currentSheet.rows || []).forEach((row, rIdx) => {
        const card = document.createElement("div");
        card.className = "synthesis-crit-card";
        const critClass = `c${row.stt}`;

        card.innerHTML = `
          <div class="synthesis-crit-title">
            <span class="btv-crit-badge ${critClass}">${escapeHtml(row.tieu_chi)}</span>
            <span style="font-size: 12px; color: var(--ink-muted); font-weight: 600;">Ảnh: ${escapeHtml((Array.isArray(row.items) && row.items.length) ? `${row.items.length} hàng dẫn chứng` : (row.img || "Chưa gán"))}</span>
          </div>

          <div class="synthesis-input-group">
            <label class="synthesis-input-label">Nội dung nhận xét đúc kết (mỗi ý 1 dòng có dấu •):</label>
            <textarea class="synthesis-textarea" id="synthNhanXet_${rIdx}" rows="4">${escapeHtml(row.nhan_xet || "")}</textarea>
          </div>

          <div class="synthesis-input-group">
            <label class="synthesis-input-label">Dẫn chứng slide cụ thể:</label>
            <textarea class="synthesis-textarea" id="synthDanChung_${rIdx}" rows="3">${escapeHtml(row.dan_chung || "")}</textarea>
          </div>
        `;

        rowsWrap.appendChild(card);
      });
    }

    // 3. Actions
    const btnAddSheet = document.getElementById("btnAddSynthSheet");
    if (btnAddSheet) {
      btnAddSheet.onclick = () => {
        const existingIds = new Set(
          roundReports.map(s => {
            const matched = findLessonForSynthesisSheet(s);
            return matched ? matched.id : s.lessonId;
          }).filter(Boolean)
        );
        const missingLessons = getLessonsForRound(activeRound).filter(l => !existingIds.has(l.id));
        if (missingLessons.length === 0) {
          const orig = btnAddSheet.innerHTML;
          btnAddSheet.innerHTML = "Đã đủ tất cả bài giảng!";
          setTimeout(() => { btnAddSheet.innerHTML = orig; }, 2200);
          return;
        }

        const existingPicker = document.getElementById("addSynthSheetPicker");
        if (existingPicker) {
          existingPicker.remove();
          return;
        }

        const barWrap = btnAddSheet.closest(".synthesis-sheet-bar-wrap");
        if (!barWrap) return;

        const picker = document.createElement("div");
        picker.id = "addSynthSheetPicker";
        picker.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 14px;background:#FFFBEB;border:1.5px dashed #F59E0B;border-radius:9px;margin-bottom:12px;";
        picker.innerHTML = `<span style="font-size:12.5px;font-weight:700;color:#92400E;">Chọn bài cần thêm vào Báo cáo BTV:</span>`;

        missingLessons.forEach(l => {
          const optBtn = document.createElement("button");
          optBtn.type = "button";
          optBtn.className = "synthesis-pill";
          optBtn.textContent = `${l.code} — ${l.title}`;
          optBtn.onclick = () => {
            const btvCritLabels = [
              "1. Điểm ưng ý",
              "2. Điểm chưa hiểu\n(Cần làm rõ)",
              "3. Đề xuất bổ sung,\ncải tiến",
              "4. Khó khăn\nkhi giảng dạy"
            ];
            const cleanCode = cleanDisplayLessonCode(l.code);
            const rNum = getLessonRound(l);
            const periodLabel = rNum === 1 ? "Tháng 11/2026" : getTodayDdMmYyyy();
            const newSheet = {
              lessonId: l.id,
              lessonCode: cleanCode,
              grade: l.grade || "",
              round: rNum,
              periodLabel,
              sheet_name: `Bài ${cleanCode} (${periodLabel})`,
              title: `NHẬN XÉT BÀI ${cleanCode}: ${String(l.title || "").toUpperCase()} (${periodLabel})`,
              subtitle: `Link: ${l.editorUrl || ""}  |  Quy mô: ${l.totalSlides || 0} slide hiển thị  |  Xuất bản: ${periodLabel}`,
              rows: CRITERIA_META.map((cm, idx) => ({
                stt: String(idx + 1),
                tieu_chi: btvCritLabels[idx] || cm.title,
                style_idx: 5 + idx,
                nhan_xet: "",
                dan_chung: "",
                img: ""
              }))
            };
            db.synthesis_reports.push(newSheet);
            sortLessonsAndReports(db);
            adminSynthesisSheetIdx = db.synthesis_reports.indexOf(newSheet);
            if (adminSynthesisSheetIdx < 0) adminSynthesisSheetIdx = 0;
            localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
            persistConfigNow(`Đang lưu sheet ${newSheet.sheet_name} lên Cloud...`);
            renderAdminSynthesisEditor();
          };
          picker.appendChild(optBtn);
        });

        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "btn-secondary";
        cancelBtn.style.cssText = "padding:4px 10px;font-size:12px;margin-left:auto;";
        cancelBtn.textContent = "Hủy";
        cancelBtn.onclick = () => picker.remove();
        picker.appendChild(cancelBtn);

        barWrap.insertAdjacentElement("afterend", picker);
      };
    }

    const btnAutoSynth = document.getElementById("btnAutoSynthesize");
    if (btnAutoSynth) {
      btnAutoSynth.onclick = () => {
        const lesson = findLessonForSynthesisSheet(currentSheet);
        if (!lesson) return;

        // Tuyến ưu tiên: lấy 100% nhận xét của Phạm Mỹ Linh & Đinh Thị Hương (ẩn danh tuyệt đối với BTV)
        const isPriorityReviewer = (t) => {
          if (!t) return false;
          if (t.id === "gv-mai" || t.id === "gv-ngan") return true;
          const nm = String(t.name || "").trim().toLowerCase();
          return nm.includes("phạm mỹ linh") || nm.includes("đinh thi hương") || nm.includes("đinh thị hương");
        };

        const stripLeadingPrefix = (str) => String(str || "")
          .replace(/^[\s•\-\*]+/, "")
          .replace(/^\[?Slide\s*\d+\]?\s*[:\-–.]?\s*/i, "")
          .replace(/^(Cô|Thầy)\s+[^:()]+:\s*/i, "")
          .replace(/\s*\((Cô|Thầy)\s+[^)]+\)\s*$/gi, "")
          .trim();

        const tokenizeVi = (str) => {
          const stop = new Set(["là", "và", "của", "cho", "với", "các", "những", "một", "này", "đó", "nên", "cần", "rất", "khá", "học", "sinh", "giáo", "viên", "slide", "bài", "khi", "thì", "để", "có", "chưa", "không", "được", "trong", "ở", "tại", "về", "hơn", "như"]);
          return String(str || "")
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s]/gu, " ")
            .split(/\s+/)
            .filter(w => w.length > 1 && !stop.has(w));
        };

        const tokenSimilarity = (aTokens, bTokens) => {
          if (!aTokens.length || !bTokens.length) return 0;
          const setA = new Set(aTokens);
          const setB = new Set(bTokens);
          let inter = 0;
          setA.forEach(t => { if (setB.has(t)) inter++; });
          const union = setA.size + setB.size - inter;
          return union > 0 ? inter / union : 0;
        };

        const extractImageSrc = (im) => {
          if (!im) return "";
          return typeof im === "string" ? im.trim() : String(im.dataUrl || im.src || "").trim();
        };

        const slideTitleMap = {};
        (lesson.slides || []).forEach(s => {
          slideTitleMap[Number(s.so)] = s.tieuDe || "";
        });

        const critKeys = ["ung_y", "chua_hieu", "cai_tien", "kho_khan"];
        let totalCollected = 0;
        let mergedClustersCount = 0;

        (currentSheet.rows || []).forEach((row, rIdx) => {
          const cKey = critKeys[(Number(row.stt) || rIdx + 1) - 1] || critKeys[rIdx];
          const priorityItems = [];
          const otherItems = [];
          const slideEvidenceMap = {};
          const priorityScreenshots = [];
          const otherScreenshots = [];

          (db.teachers || []).forEach(t => {
            const rev = findTeacherLessonReview(t, lesson.id);
            if (!rev || !rev.criteria || !rev.criteria[cKey]) return;
            const isPriority = isPriorityReviewer(t);
            const pts = ensureCriterionPoints(rev.criteria[cKey]);

            pts.forEach(pt => {
              const ptImgs = (Array.isArray(pt.images) ? pt.images : []).map(extractImageSrc).filter(Boolean);
              const ptSlideNum = pt.slide ? (Number(pt.slide) || null) : null;
              ptImgs.forEach(src => {
                const entry = { src, slide: ptSlideNum };
                if (isPriority) {
                  if (!priorityScreenshots.some(x => x.src === src)) priorityScreenshots.push(entry);
                } else {
                  if (!otherScreenshots.some(x => x.src === src)) otherScreenshots.push(entry);
                }
              });

              const rawTxt = String(pt.text || "").trim();
              if (!rawTxt || /^\(Đính kèm ảnh\)$/i.test(rawTxt)) return;

              const subLines = rawTxt.split(/\n+/).map(l => l.trim()).filter(l => l.length > 0 && !/^\(Đính kèm ảnh\)$/i.test(l));
              subLines.forEach(line => {
                const slideMatch = line.match(/^\[?Slide\s*(\d+)\]?/i);
                const sNum = ptSlideNum || (slideMatch ? Number(slideMatch[1]) : null);
                const clean = stripLeadingPrefix(line);
                if (!clean) return;
                totalCollected++;

                const itemObj = {
                  teacherId: t.id,
                  isPriority,
                  slide: sNum,
                  text: clean,
                  tokens: tokenizeVi(clean),
                  images: ptImgs
                };
                if (isPriority) {
                  priorityItems.push(itemObj);
                } else {
                  otherItems.push(itemObj);
                }

                if (sNum) {
                  if (!slideEvidenceMap[sNum]) slideEvidenceMap[sNum] = [];
                  const snippet = clean.length > 105 ? clean.slice(0, 102).trim() + "..." : clean;
                  if (isPriority) {
                    slideEvidenceMap[sNum].unshift(snippet);
                  } else if (slideEvidenceMap[sNum].length < 2) {
                    slideEvidenceMap[sNum].push(snippet);
                  }
                }
              });
            });
          });

          // Bước 1: Lấy 100% ý của Phạm Mỹ Linh & Đinh Thị Hương; nếu 2 cô trùng ý nhau thì gộp thành 1 dòng
          const priorityClusters = [];
          priorityItems.forEach(item => {
            let matched = null;
            for (const cl of priorityClusters) {
              const sameSlide = (cl.slide && item.slide && cl.slide === item.slide);
              const sim = tokenSimilarity(cl.tokens, item.tokens);
              if ((sameSlide && sim >= 0.34) || sim >= 0.50) {
                matched = cl;
                break;
              }
            }
            if (matched) {
              matched.items.push(item);
              matched.teacherIds.add(item.teacherId);
              if (item.slide && !matched.slides.includes(item.slide)) matched.slides.push(item.slide);
              if (item.text.length > matched.repText.length && item.text.length <= 280) {
                matched.repText = item.text;
              }
              (item.images || []).forEach(src => {
                if (!matched.images.includes(src)) matched.images.push(src);
              });
            } else {
              priorityClusters.push({
                slide: item.slide,
                slides: item.slide ? [item.slide] : [],
                repText: item.text,
                tokens: item.tokens,
                items: [item],
                teacherIds: new Set([item.teacherId]),
                images: [...(item.images || [])],
                isPriority: true
              });
            }
          });

          // Bước 2: Với các GV còn lại: nếu trùng với Phạm Mỹ Linh hoặc Đinh Thị Hương -> BỎ QUA; nếu là ý mới -> giữ bổ sung & gom trùng giữa các GV còn lại
          const otherClusters = [];
          otherItems.forEach(item => {
            const dupWithPriority = priorityClusters.some(pcl => {
              const sameSlide = (pcl.slide && item.slide && pcl.slide === item.slide);
              const sim = tokenSimilarity(pcl.tokens, item.tokens);
              return (sameSlide && sim >= 0.26) || sim >= 0.44;
            });
            if (dupWithPriority) {
              return;
            }

            let matched = null;
            for (const cl of otherClusters) {
              const sameSlide = (cl.slide && item.slide && cl.slide === item.slide);
              const sim = tokenSimilarity(cl.tokens, item.tokens);
              if ((sameSlide && sim >= 0.28) || sim >= 0.48) {
                matched = cl;
                break;
              }
            }
            if (matched) {
              matched.items.push(item);
              matched.teacherIds.add(item.teacherId);
              if (item.slide && !matched.slides.includes(item.slide)) matched.slides.push(item.slide);
              if (item.text.length > matched.repText.length && item.text.length <= 260) {
                matched.repText = item.text;
              }
              (item.images || []).forEach(src => {
                if (!matched.images.includes(src)) matched.images.push(src);
              });
            } else {
              otherClusters.push({
                slide: item.slide,
                slides: item.slide ? [item.slide] : [],
                repText: item.text,
                tokens: item.tokens,
                items: [item],
                teacherIds: new Set([item.teacherId]),
                images: [...(item.images || [])],
                isPriority: false
              });
            }
          });

          priorityClusters.sort((a, b) => (a.slide || 999) - (b.slide || 999));
          otherClusters.sort((a, b) => {
            if (b.teacherIds.size !== a.teacherIds.size) return b.teacherIds.size - a.teacherIds.size;
            return (a.slide || 999) - (b.slide || 999);
          });

          const allClusters = [...priorityClusters, ...otherClusters];
          mergedClustersCount += allClusters.length;

          // Tuyệt đối ẩn danh: xuất toàn bộ dưới dạng bullet đồng nhất
          const bullets = allClusters.map(cl => {
            const slideTag = cl.slides.length
              ? ` (${cl.slides.sort((a, b) => a - b).map(n => `Slide ${n}`).join(", ")})`
              : "";
            const txt = cl.repText.endsWith(".") ? cl.repText.slice(0, -1) : cl.repText;
            return `• ${txt}${slideTag}.`;
          });

          const slideNums = Object.keys(slideEvidenceMap).map(Number).sort((a, b) => a - b);
          const evidenceLines = slideNums.map(n => {
            const title = slideTitleMap[n] ? ` (${slideTitleMap[n]})` : "";
            return `• Slide ${n}${title}: ${slideEvidenceMap[n][0]}`;
          });

          row.nhan_xet = bullets.length > 0 ? bullets.join("\n") : "• Chưa có ý kiến đóng góp từ giáo viên ở mục này.";
          row.dan_chung = evidenceLines.length > 0 ? evidenceLines.join("\n") : "• Nhận xét tổng thể toàn bài.";

          // Ưu tiên ảnh chụp slide thật do giáo viên chụp đính kèm (ưu tiên Linh/Hương trước)
          const realScreenshots = [...priorityScreenshots];
          otherScreenshots.forEach(os => {
            if (!realScreenshots.some(x => x.src === os.src)) realScreenshots.push(os);
          });

          if (realScreenshots.length > 0) {
            row.img = realScreenshots[0].src;
          }
          if (realScreenshots.length > 1) {
            // Tạo nhiều dòng minh họa để BTV xem được đầy đủ các ảnh chụp slide thật
            row.items = realScreenshots.map((sc, idx) => {
              const matchBullets = allClusters
                .filter(cl => (cl.images || []).includes(sc.src) || (sc.slide && cl.slides.includes(sc.slide)))
                .map(cl => {
                  const slideTag = cl.slides.length ? ` (${cl.slides.sort((a, b) => a - b).map(n => `Slide ${n}`).join(", ")})` : "";
                  const txt = cl.repText.endsWith(".") ? cl.repText.slice(0, -1) : cl.repText;
                  return `• ${txt}${slideTag}.`;
                });
              const itemText = idx === 0 && matchBullets.length === 0
                ? row.nhan_xet
                : (matchBullets.length > 0 ? matchBullets.join("\n") : (idx === 0 ? row.nhan_xet : "• Hình ảnh minh họa slide thực tế từ nhận xét giáo viên."));
              const slideLabel = sc.slide ? `Slide ${sc.slide}${slideTitleMap[sc.slide] ? ` (${slideTitleMap[sc.slide]})` : ""}` : `Ảnh minh họa ${idx + 1}`;
              return {
                img: sc.src,
                caption: sc.slide ? `Slide ${sc.slide}` : `Ảnh ${idx + 1}`,
                nhan_xet: itemText,
                dan_chung: idx === 0 ? row.dan_chung : `• ${slideLabel}`
              };
            });
          } else {
            delete row.items;
          }

          const nxEl = document.getElementById(`synthNhanXet_${rIdx}`);
          const dcEl = document.getElementById(`synthDanChung_${rIdx}`);
          if (nxEl) nxEl.value = row.nhan_xet;
          if (dcEl) dcEl.value = row.dan_chung;
        });

        // Cập nhật ngày xuất bản nếu không phải đợt lưu trữ Tháng 11/2026
        if (!isNov2026ArchiveSheet(currentSheet)) {
          const todayStr = getTodayDdMmYyyy();
          const cleanCode = cleanDisplayLessonCode(currentSheet.lessonCode || lesson.code);
          currentSheet.periodLabel = todayStr;
          currentSheet.lessonCode = cleanCode;
          currentSheet.sheet_name = `Bài ${cleanCode} (${todayStr})`;
          currentSheet.title = `NHẬN XÉT BÀI ${cleanCode}: ${String(lesson.title || "").toUpperCase()} (${todayStr})`;
          currentSheet.subtitle = `Link: ${lesson.editorUrl || ""}  |  Quy mô: ${lesson.totalSlides || 0} slide hiển thị  |  Xuất bản: ${todayStr}`;
        }

        localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
        persistConfigNow("Đang lưu bản tổng hợp BTV lên Cloud...");
        renderAdminSynthesisEditor();

        const btnUpdated = document.getElementById("btnAutoSynthesize");
        if (btnUpdated) {
          const orig = btnUpdated.innerHTML;
          btnUpdated.innerHTML = `Đã tổng hợp ${totalCollected} ý → ${mergedClustersCount} ý ẩn danh!`;
          setTimeout(() => { btnUpdated.innerHTML = orig; }, 2800);
        }
      };
    }

    const btnToggleRaw = document.getElementById("btnToggleRawRef");
    if (btnToggleRaw) {
      btnToggleRaw.onclick = () => {
        isRawRefDrawerOpen = !isRawRefDrawerOpen;
        renderSynthesisRawDrawer(currentSheet);
      };
    }

    const btnCloseRaw = document.getElementById("btnCloseRawDrawer");
    if (btnCloseRaw) {
      btnCloseRaw.onclick = () => {
        isRawRefDrawerOpen = false;
        renderSynthesisRawDrawer(currentSheet);
      };
    }

    renderSynthesisRawDrawer(currentSheet);

    const btnSave = document.getElementById("btnSaveSynthesis");
    if (btnSave) {
      btnSave.onclick = async () => {
        btnSave.disabled = true;
        btnSave.innerHTML = `Đang lưu...`;

        (currentSheet.rows || []).forEach((row, rIdx) => {
          const nxEl = document.getElementById(`synthNhanXet_${rIdx}`);
          const dcEl = document.getElementById(`synthDanChung_${rIdx}`);
          if (nxEl) {
            row.nhan_xet = nxEl.value;
            if (Array.isArray(row.items) && row.items.length > 0) {
              const lines = nxEl.value.split("\n").map(l => l.trim()).filter(Boolean);
              if (lines.length === row.items.length) {
                lines.forEach((ln, idx) => { row.items[idx].nhan_xet = ln; });
              } else {
                delete row.items;
              }
            }
          }
          if (dcEl) row.dan_chung = dcEl.value;
        });

        if (!isNov2026ArchiveSheet(currentSheet)) {
          const lesson = findLessonForSynthesisSheet(currentSheet);
          const todayStr = getTodayDdMmYyyy();
          const cleanCode = cleanDisplayLessonCode(currentSheet.lessonCode || (lesson && lesson.code) || "");
          if (cleanCode) {
            currentSheet.periodLabel = todayStr;
            currentSheet.lessonCode = cleanCode;
            currentSheet.sheet_name = `Bài ${cleanCode} (${todayStr})`;
            if (lesson && lesson.title) {
              currentSheet.title = `NHẬN XÉT BÀI ${cleanCode}: ${String(lesson.title).toUpperCase()} (${todayStr})`;
              currentSheet.subtitle = `Link: ${lesson.editorUrl || ""}  |  Quy mô: ${lesson.totalSlides || 0} slide hiển thị  |  Xuất bản: ${todayStr}`;
            }
          }
        }

        localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
        await persistConfigNow("Đang xuất bản Báo cáo BTV lên Cloud...");
        logUserActivity("save_synthesis", "Lưu xuất bản Báo cáo BTV", currentSheet.sheet_name || currentSheet.title || "", currentSheet.lessonCode || "");
        renderAdminSynthesisEditor();

        const btnRefreshed = document.getElementById("btnSaveSynthesis");
        if (btnRefreshed) {
          btnRefreshed.disabled = false;
          btnRefreshed.innerHTML = `Đã lưu xuất bản!`;
          setTimeout(() => {
            btnRefreshed.innerHTML = `Lưu xuất bản BTV`;
          }, 2500);
        }
      };
    }

    const btnCopy = document.getElementById("btnCopyBtvLink");
    if (btnCopy) {
      btnCopy.onclick = () => {
        const btvUrl = `${window.location.origin}${window.location.pathname}?role=btv`;
        navigator.clipboard.writeText(btvUrl).then(() => {
          const orig = btnCopy.innerHTML;
          btnCopy.innerHTML = `Đã chép link!`;
          setTimeout(() => { btnCopy.innerHTML = orig; }, 2000);
        }).catch(() => {
          alert(`Link gửi BTV:\n${btvUrl}`);
        });
      };
    }

    const btnPreview = document.getElementById("btnPreviewBtvView");
    if (btnPreview) {
      btnPreview.onclick = () => {
        if (!hasAdminPrivilege(currentUser)) return;
        isAdminPreviewingBtv = true;
        isAdminView = false;
        renderAll();
      };
    }
  }

  function openQuickInspectModal(gvId, lessonId) {
    const dialog = document.getElementById("adminQuickInspectModal");
    const titleEl = document.getElementById("quickInspectTitle");
    const metaEl = document.getElementById("quickInspectMeta");
    const bodyEl = document.getElementById("quickInspectBody");
    const btnActAs = document.getElementById("btnInspectActAsTeacher");
    if (!dialog || !bodyEl) return;

    const teacher = (db.teachers || []).find(t => t.id === gvId);
    const lesson = (db.lessons || []).find(l => l.id === lessonId);
    if (!teacher || !lesson) return;

    const rev = findTeacherLessonReview(teacher, lesson.id);
    const hasContent = hasReviewContent(rev);

    if (titleEl) {
      titleEl.textContent = `Cô ${teacher.name} — Bài ${lesson.code}: ${lesson.title}`;
    }

    let statusText = "Chưa có nhận xét";
    if (rev && rev.status === "submitted" && hasContent) {
      statusText = "Đã nộp chính thức";
    } else if (hasContent) {
      statusText = "Đang soạn (Nháp)";
    }

    let totalPoints = 0;
    const critColors = [
      { bg: "#ECFDF5", text: "#065F46" },
      { bg: "#FFFBEB", text: "#92400E" },
      { bg: "#FFF1F2", text: "#9D174D" },
      { bg: "#FFE4E6", text: "#881337" }
    ];

    let bodyHtml = "";
    CRITERIA_META.forEach((cm, idx) => {
      const pts = (rev && rev.criteria && rev.criteria[cm.key])
        ? ensureCriterionPoints(rev.criteria[cm.key]).filter(p => (p.text && p.text.trim().length > 0) || (p.images && p.images.length > 0))
        : [];
      totalPoints += pts.length;
      const color = critColors[idx];

      let ptsHtml = "";
      if (pts.length === 0) {
        ptsHtml = `<p style="font-size:12.5px;color:#64748B;margin:0;">Chưa ghi ý kiến ở tiêu chí này.</p>`;
      } else {
        ptsHtml = pts.map((pt, pIdx) => {
          const sBadge = pt.slide ? `<span class="slide-tag-chip">Slide ${escapeHtml(pt.slide)}</span>` : `<span class="slide-tag-chip">Chung</span>`;
          const imgs = (pt.images || [])
            .map(src => `<div class="attached-thumb-wrap"><img src="${src}" data-preview-img="${src}" alt="Ảnh"></div>`)
            .join("");
          return `
            <div class="inspect-point-item">
              <div style="display:flex;align-items:center;gap:6px;margin-bottom:4px;">
                <strong style="font-size:12px;color:#475569;">Ý ${pIdx + 1}:</strong>
                ${sBadge}
              </div>
              <div class="teacher-review-text">${escapeHtml(pt.text || "(Chỉ có ảnh đính kèm)")}</div>
              ${imgs ? `<div class="attached-images-list" style="margin-top:6px;">${imgs}</div>` : ""}
            </div>
          `;
        }).join("");
      }

      bodyHtml += `
        <div class="inspect-crit-card">
          <div class="inspect-crit-head" style="background:${color.bg};color:${color.text};">
            <span>${escapeHtml(cm.title)}</span>
            <span style="font-size:12px;">${pts.length} ý</span>
          </div>
          <div class="inspect-crit-points">${ptsHtml}</div>
        </div>
      `;
    });

    if (metaEl) {
      metaEl.textContent = `Trạng thái: ${statusText} · Tổng cộng: ${totalPoints} ý nhận xét · Mã PIN GV: ${teacher.pin}`;
    }

    bodyEl.innerHTML = bodyHtml;
    bodyEl.querySelectorAll("[data-preview-img]").forEach(imgEl => {
      imgEl.addEventListener("click", () => {
        document.getElementById("lightboxImg").src = imgEl.dataset.previewImg;
        document.getElementById("lightboxDialog").showModal();
      });
    });

    if (btnActAs) {
      btnActAs.onclick = () => {
        dialog.close();
        currentUser = { id: teacher.id, name: teacher.name, role: "teacher" };
        localStorage.setItem(SESSION_KEY, JSON.stringify(currentUser));
        currentLessonId = lesson.id;
        isAdminView = false;
        document.getElementById("teacherWorkspace").classList.remove("hidden");
        document.getElementById("adminWorkspace").classList.add("hidden");
        renderAll();
      };
    }

    dialog.showModal();
  }

  function renderComparisonBySlide(grid, lesson, lessonReviews) {
    const groupsMap = new Map();
    const critLabels = {
      ung_y: "Điểm ưng ý",
      chua_hieu: "Chưa hiểu / Cần làm rõ",
      cai_tien: "Đề xuất cải tiến",
      kho_khan: "Khó khăn thực tế"
    };

    lessonReviews.forEach(r => {
      const shortName = r.teacherName ? `Cô ${r.teacherName.split(" ").slice(-2).join(" ")}` : r.teacherId;
      CRITERIA_META.forEach(cm => {
        const cData = r.criteria && r.criteria[cm.key];
        if (!cData) return;
        const pts = ensureCriterionPoints(cData).filter(p => (p.text && p.text.trim().length > 0) || (p.images && p.images.length > 0));
        pts.forEach(pt => {
          const slideKey = (pt.slide && String(pt.slide).trim() !== "") ? String(Number(pt.slide) || pt.slide) : "CHUNG";
          if (!groupsMap.has(slideKey)) {
            groupsMap.set(slideKey, { key: slideKey, byCrit: { ung_y: [], chua_hieu: [], cai_tien: [], kho_khan: [] }, total: 0 });
          }
          const grp = groupsMap.get(slideKey);
          grp.byCrit[cm.key].push({ author: shortName, pt });
          grp.total++;
        });
      });
    });

    if (groupsMap.size === 0) {
      grid.innerHTML = `<p style="font-size:13px;color:#64748B;padding:12px;">Chưa có ý kiến đóng góp nào cho bài giảng này theo bộ lọc đã chọn.</p>`;
      return;
    }

    const sortedKeys = Array.from(groupsMap.keys()).sort((a, b) => {
      if (a === "CHUNG") return 1;
      if (b === "CHUNG") return -1;
      return (Number(a) || 9999) - (Number(b) || 9999);
    });

    sortedKeys.forEach(sKey => {
      const grp = groupsMap.get(sKey);
      const slideMeta = sKey !== "CHUNG" && Array.isArray(lesson.slides)
        ? lesson.slides.find(s => String(s.so ?? s.number) === sKey)
        : null;
      const slideTitleText = slideMeta ? (slideMeta.tieuDe || slideMeta.title) : "";
      const slideTitle = sKey === "CHUNG"
        ? "Nhận xét chung toàn bài"
        : (slideTitleText || `Slide ${sKey} — Bài ${lesson.code}`);

      const card = document.createElement("div");
      card.className = "slide-group-card";

      let colsHtml = "";
      CRITERIA_META.forEach(cm => {
        const list = grp.byCrit[cm.key];
        if (!list || list.length === 0) return;

        const itemsHtml = list.map(item => {
          const imgs = (item.pt.images || [])
            .map(src => `<div class="attached-thumb-wrap"><img src="${src}" data-preview-img="${src}" alt="Ảnh"></div>`)
            .join("");
          return `
            <div class="slide-feedback-item">
              <span class="feedback-author-tag">${escapeHtml(item.author)}</span>
              <div class="teacher-review-text">${escapeHtml(item.pt.text || "(Chỉ có ảnh đính kèm)")}</div>
              ${imgs ? `<div class="attached-images-list" style="margin-top:6px;">${imgs}</div>` : ""}
            </div>
          `;
        }).join("");

        colsHtml += `
          <div class="slide-col-crit">
            <div class="slide-col-title ${cm.key}">${critLabels[cm.key]} (${list.length})</div>
            ${itemsHtml}
          </div>
        `;
      });

      card.innerHTML = `
        <div class="slide-group-head">
          <div class="slide-group-title-wrap">
            <span class="slide-group-pill">${sKey === "CHUNG" ? "Chung" : `Slide ${escapeHtml(sKey)}`}</span>
            <span class="slide-group-title">${escapeHtml(slideTitle)}</span>
          </div>
          <span style="font-size:12px;font-weight:700;color:#475569;">${grp.total} ý kiến</span>
        </div>
        <div class="slide-group-body">${colsHtml}</div>
      `;

      card.querySelectorAll("[data-preview-img]").forEach(imgEl => {
        imgEl.addEventListener("click", () => {
          document.getElementById("lightboxImg").src = imgEl.dataset.previewImg;
          document.getElementById("lightboxDialog").showModal();
        });
      });

      grid.appendChild(card);
    });
  }

  function isUserRecordOnline(pr) {
    if (!pr || pr.isOnline === false) return false;
    const lastMs = pr.lastSeenAt ? (Date.parse(pr.lastSeenAt) || Date.parse(pr.updatedAt || "") || 0) : 0;
    if (!lastMs) return false;
    return (Date.now() - lastMs) < USER_ONLINE_TTL_MS;
  }

  function getTeacherLatestReviewSummary(teacher) {
    if (!teacher || !Array.isArray(db.reviews)) return { latestRev: null, v2DoneCount: 0, v2Total: 0 };
    const tName = (teacher.name || "").trim().toLowerCase();
    const v2Lessons = getLessonsForRound(2);
    const v2Ids = new Set(v2Lessons.map(l => l.id));

    let v2DoneCount = 0;
    v2Lessons.forEach(l => {
      const r = findTeacherLessonReview(teacher, l.id);
      if (r && hasReviewContent(r)) v2DoneCount++;
    });

    let latestRev = null;
    let latestMs = 0;
    db.reviews.forEach(r => {
      if (!r || !v2Ids.has(r.lessonId)) return;
      const rn = (r.teacherName || "").trim().toLowerCase();
      const match = r.teacherId === teacher.id || (tName && rn && (rn === tName || rn.includes(tName) || tName.includes(rn)));
      if (!match) return;
      if (!hasReviewContent(r) && !r.updatedAt) return;
      const ms = Date.parse(r.updatedAt || "") || 0;
      if (ms > latestMs) {
        latestMs = ms;
        latestRev = r;
      }
    });

    return { latestRev, v2DoneCount, v2Total: v2Lessons.length };
  }

  function getEffectiveAccountPresence(account) {
    const rawPr = (db.presence && db.presence[account.id]) ? db.presence[account.id] : null;
    const pr = (rawPr && (rawPr.lastSeenAt || rawPr.statusText)) ? rawPr : null;
    const prMs = pr && pr.lastSeenAt ? (Date.parse(pr.lastSeenAt) || Date.parse(pr.updatedAt || "") || 0) : 0;
    if (account.role !== "teacher") {
      return {
        isOnline: isUserRecordOnline(pr),
        statusText: (pr && pr.statusText) ? pr.statusText : "Chưa truy cập",
        lastSeenAt: pr ? pr.lastSeenAt : null,
        deviceLabel: pr ? (pr.deviceLabel || "") : "",
        v2Badge: ""
      };
    }

    const { latestRev, v2DoneCount, v2Total } = getTeacherLatestReviewSummary(account);
    const revMs = latestRev && latestRev.updatedAt ? (Date.parse(latestRev.updatedAt) || 0) : 0;
    const v2Badge = v2Total > 0 ? `V2: ${v2DoneCount}/${v2Total} bài` : "";

    if (revMs > prMs && latestRev) {
      const l = (db.lessons || []).find(item => item.id === latestRev.lessonId);
      const code = l ? l.code : (latestRev.lessonId || "");
      const stLabel = latestRev.status === "submitted" ? "Đã nộp" : "Đang soạn";
      const staleTabNote = !prMs ? " (tab chưa F5)" : "";
      return {
        isOnline: (Date.now() - revMs) < USER_ONLINE_TTL_MS,
        statusText: `${stLabel} Bài ${code}${staleTabNote}`,
        lastSeenAt: latestRev.updatedAt,
        deviceLabel: pr ? (pr.deviceLabel || "") : "",
        v2Badge
      };
    }

    if (pr && prMs > 0) {
      return {
        isOnline: isUserRecordOnline(pr),
        statusText: pr.statusText || "Đang hoạt động",
        lastSeenAt: pr.lastSeenAt,
        deviceLabel: pr.deviceLabel || "",
        v2Badge
      };
    }

    return {
      isOnline: false,
      statusText: v2DoneCount > 0 ? `Đã lưu ${v2DoneCount} bài V2` : "Chưa truy cập bản V2",
      lastSeenAt: null,
      deviceLabel: "",
      v2Badge
    };
  }

  function formatRelativeTimeAgo(isoStr) {
    if (!isoStr) return "Chưa truy cập";
    const diffSec = Math.max(0, Math.floor((Date.now() - (Date.parse(isoStr) || 0)) / 1000));
    if (diffSec < 45) return "Vừa xong (Đang trực tuyến)";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} phút trước`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} giờ trước`;
    return new Date(isoStr).toLocaleString("vi-VN");
  }

  function formatSessionDuration(startIso, endIso) {
    const sMs = Date.parse(startIso || "") || 0;
    const eMs = Date.parse(endIso || "") || 0;
    if (!sMs || !eMs || eMs < sMs) return "—";
    const totalSec = Math.round((eMs - sMs) / 1000);
    if (totalSec < 60) return `${totalSec} giây`;
    const totalMin = Math.floor(totalSec / 60);
    const remSec = totalSec % 60;
    if (totalMin < 5) return remSec > 0 ? `${totalMin}p ${remSec}s` : `${totalMin} phút`;
    if (totalMin < 60) return `${totalMin} phút`;
    const hr = Math.floor(totalMin / 60);
    const remMin = totalMin % 60;
    return remMin > 0 ? `${hr}g ${remMin}p` : `${hr} giờ`;
  }

  function formatSessionWindow(startIso, endIso) {
    if (!startIso) return "—";
    const pad = (n) => String(n).padStart(2, "0");
    const s = new Date(startIso);
    if (Number.isNaN(s.getTime())) return "—";
    const sTime = `${pad(s.getHours())}:${pad(s.getMinutes())}`;
    const datePart = `${pad(s.getDate())}/${pad(s.getMonth() + 1)}`;
    const e = endIso ? new Date(endIso) : null;
    if (!e || Number.isNaN(e.getTime())) return `${sTime} · ${datePart}`;
    const eTime = `${pad(e.getHours())}:${pad(e.getMinutes())}`;
    return `${sTime} → ${eTime} · ${datePart}`;
  }

  function collectBtvSessionsList() {
    const rows = [];
    (btvPresenceRecords || []).forEach(v => {
      if (!v) return;
      const shortCode = formatShortViewerId(v.viewerId);
      if (Array.isArray(v.recentSessions) && v.recentSessions.length > 0) {
        v.recentSessions.forEach(s => {
          if (!s) return;
          const isSessOnline = (s.isOnline !== false) && isViewerOnline({ lastSeenAt: s.lastSeenAt, isOnline: s.isOnline });
          rows.push({
            viewerId: v.viewerId,
            shortCode,
            name: v.name || "Ẩn danh",
            deviceLabel: s.deviceLabel || v.deviceLabel || "",
            startedAt: s.startedAt,
            lastSeenAt: s.lastSeenAt || s.startedAt,
            isOnline: isSessOnline,
            viewedSheets: Array.isArray(s.viewedSheets) ? s.viewedSheets : [],
            comparedLessons: Array.isArray(s.comparedLessons) ? s.comparedLessons : [],
            zoomedCount: Number(s.zoomedCount || 0),
            downloads: Array.isArray(s.downloads) ? s.downloads : [],
            isLegacySummary: false
          });
        });
      } else {
        rows.push({
          viewerId: v.viewerId,
          shortCode,
          name: v.name || "Ẩn danh",
          deviceLabel: v.deviceLabel || "",
          startedAt: v.firstSeenAt || v.lastSeenAt || v.updatedAt,
          lastSeenAt: v.lastSeenAt || v.updatedAt || v.firstSeenAt,
          isOnline: isViewerOnline(v),
          viewedSheets: Array.isArray(v.viewedSheets) ? v.viewedSheets : [],
          comparedLessons: [],
          zoomedCount: 0,
          downloads: [],
          visitCountBadge: v.visitCount || 1,
          isLegacySummary: true
        });
      }
    });
    return rows.sort((a, b) => (Date.parse(b.lastSeenAt || b.startedAt || "") || 0) - (Date.parse(a.lastSeenAt || a.startedAt || "") || 0));
  }

  function renderAdminActivityPanel() {
    const panel = document.getElementById("adminPanelActivity");
    if (!panel) return;

    const allTrackedAccounts = [
      ...(db.teachers || []).map(t => ({ id: t.id, name: t.name, role: "teacher" })),
      { id: "admin", name: "Ban Quản lý", role: "admin" }
    ];

    const accountCardsHtml = allTrackedAccounts.map(u => {
      const eff = getEffectiveAccountPresence(u);
      const isOnline = eff.isOnline;
      const roleLabel = u.role === "admin" ? "Quản lý" : "Giáo viên";
      const statusText = eff.statusText || "Chưa truy cập";
      const metaParts = [
        eff.lastSeenAt ? `${isOnline ? "● Online" : "○ Offline"} · ${formatRelativeTimeAgo(eff.lastSeenAt)}` : "○ Chưa đăng nhập",
        eff.deviceLabel || "",
        eff.v2Badge || ""
      ].filter(Boolean);
      const timeMeta = metaParts.join(" · ");

      return `
        <div class="presence-card ${isOnline ? "is-online" : ""}">
          <div class="presence-card-top">
            <span class="presence-user-name">
              <span class="presence-dot ${isOnline ? "online" : ""}"></span>
              ${escapeHtml(u.name)}
            </span>
            <span class="presence-role-tag ${escapeHtml(u.role)}">${roleLabel}</span>
          </div>
          <div class="presence-activity-text">${escapeHtml(statusText)}</div>
          <div class="presence-time-meta">${escapeHtml(timeMeta)}</div>
        </div>
      `;
    }).join("");

    const sortedBtv = [...(btvPresenceRecords || [])].sort((a, b) => {
      const aOn = isViewerOnline(a) ? 1 : 0;
      const bOn = isViewerOnline(b) ? 1 : 0;
      if (bOn !== aOn) return bOn - aOn;
      return (Date.parse(b.lastSeenAt || b.updatedAt || "") || 0) - (Date.parse(a.lastSeenAt || a.updatedAt || "") || 0);
    });

    const btvCardsHtml = sortedBtv.length === 0
      ? `<div style="grid-column:1 / -1;padding:12px 14px;border:1px dashed #BAE6FD;border-radius:10px;background:#F0F9FF;color:#0369A1;font-size:12.5px;">Chưa có BTV mở link <code>?role=btv</code>.</div>`
      : sortedBtv.map(v => {
          const online = isViewerOnline(v);
          const viewedCount = Array.isArray(v.viewedSheets) ? v.viewedSheets.length : 0;
          const currentLabel = v.currentSheet || "Trang Báo cáo BTV";
          const shortCode = formatShortViewerId(v.viewerId);
          const deviceTag = [shortCode, v.deviceLabel || "Chưa rõ trình duyệt"].filter(Boolean).join(" · ");
          const timeMeta = `${online ? "● Đang xem" : "○ Offline"} · ${v.visitCount || 1} lượt · ${formatRelativeTimeAgo(v.lastSeenAt || v.updatedAt)}`;
          return `
            <div class="presence-card ${online ? "is-online" : ""}">
              <div class="presence-card-top">
                <span class="presence-user-name">
                  <span class="presence-dot ${online ? "online" : ""}"></span>
                  ${escapeHtml(v.name || "Ẩn danh")}
                </span>
                <span class="presence-role-tag btv">${escapeHtml(shortCode || "BTV")}</span>
              </div>
              <div class="presence-activity-text">${escapeHtml(currentLabel)} · ${viewedCount} mục</div>
              <div class="presence-time-meta">${escapeHtml(deviceTag)} · ${escapeHtml(timeMeta)}</div>
            </div>
          `;
        }).join("");

    const allSessions = collectBtvSessionsList();
    const dlSessionsCount = allSessions.filter(s => s.downloads.length > 0).length;
    const viewOnlySessionsCount = allSessions.filter(s => s.downloads.length === 0).length;
    const filteredSessions = allSessions.filter(s => {
      if (btvSessionActionFilter === "downloaded") return s.downloads.length > 0;
      if (btvSessionActionFilter === "view_only") return s.downloads.length === 0;
      return true;
    });

    const sessionRowsHtml = filteredSessions.length === 0
      ? `<tr><td colspan="7" style="text-align:center;color:#64748B;padding:16px;">Chưa có phiên truy cập BTV ở bộ lọc này.</td></tr>`
      : filteredSessions.map(s => {
          const hasDownload = s.downloads.length > 0;
          const lastDl = hasDownload ? s.downloads[s.downloads.length - 1] : null;
          const dlTime = lastDl && lastDl.at ? formatPresenceTime(lastDl.at).split(" · ")[0] : "";
          const behaviorHtml = hasDownload
            ? `<span class="act-behavior-badge downloaded" title="${escapeHtml(lastDl ? lastDl.file : "")}">Có tải file (${s.downloads.length})</span>${dlTime ? `<div style="font-size:11px;color:#065F46;margin-top:2px;">Lúc ${escapeHtml(dlTime)}</div>` : ""}`
            : `<span class="act-behavior-badge view-only">Chỉ xem</span>`;

          const deviceStr = [s.shortCode, s.deviceLabel || "—"].filter(Boolean).join(" · ");
          const durationStr = formatSessionDuration(s.startedAt, s.lastSeenAt);
          const timeWindowStr = formatSessionWindow(s.startedAt, s.lastSeenAt);
          const scopeParts = [];
          if (s.viewedSheets.length > 0) scopeParts.push(`${s.viewedSheets.length} mục`);
          if (s.comparedLessons.length > 0) scopeParts.push(`${s.comparedLessons.length} so sánh`);
          if (s.zoomedCount > 0) scopeParts.push(`${s.zoomedCount} ảnh`);
          const scopeTitle = s.viewedSheets.join(" | ");
          const statusBadge = s.isOnline
            ? `<span class="btv-status-badge online">Online</span>`
            : `<span class="btv-status-badge offline">Đã thoát</span>`;

          return `
            <tr>
              <td>
                <strong>${escapeHtml(s.name)}</strong>
                ${s.isLegacySummary && s.visitCountBadge > 1 ? `<div style="font-size:11px;color:#64748B;">Gộp ${s.visitCountBadge} lượt cũ</div>` : ""}
              </td>
              <td style="font-size:12px;color:#334155;">${escapeHtml(deviceStr)}</td>
              <td style="font-family:var(--font-mono);font-size:11.5px;white-space:nowrap;">${escapeHtml(timeWindowStr)}</td>
              <td><span class="act-duration-pill${s.isOnline ? " live" : ""}">${escapeHtml(durationStr)}</span></td>
              <td>${statusBadge}</td>
              <td>${behaviorHtml}</td>
              <td style="font-size:12px;color:#475569;" title="${escapeHtml(scopeTitle)}">${escapeHtml(scopeParts.join(" · ") || "Mở trang")}</td>
            </tr>
          `;
        }).join("");

    const logs = Array.isArray(db.activityLogs) ? db.activityLogs : [];
    const countsByRole = {
      ALL: logs.length,
      teacher: logs.filter(i => i && i.role === "teacher").length,
      btv: logs.filter(i => i && i.role === "btv").length,
      admin: logs.filter(i => i && i.role === "admin").length
    };
    const filteredLogs = logs.filter(item => {
      if (!item) return false;
      if (activityRoleFilter === "ALL") return true;
      return item.role === activityRoleFilter;
    });

    const logsHtml = filteredLogs.length === 0
      ? `<tr><td colspan="4" style="text-align:center;color:#64748B;padding:16px;">Chưa có dữ liệu.</td></tr>`
      : filteredLogs.map(item => {
          const roleLabel = item.role === "admin" ? "Quản lý" : (item.role === "btv" ? "BTV" : "GV");
          const timeStr = item.timestamp ? formatPresenceTime(item.timestamp) : "—";
          const isBugAct = item.actionType === "report_bug" || item.actionType === "reply_bug";
          return `
            <tr>
              <td class="activity-time">${escapeHtml(timeStr)}</td>
              <td>
                <span class="presence-role-tag ${escapeHtml(item.role || "teacher")}">${roleLabel}</span>
                <strong style="margin-left:5px;">${escapeHtml(item.userName || "")}</strong>
              </td>
              <td style="font-weight:700;color:var(--pink-700);">${escapeHtml(item.actionLabel || "")}</td>
              <td style="color:#475569;">
                ${escapeHtml(item.detail || item.lessonCode || "—")}
                ${isBugAct ? `<button type="button" class="btn-row-act" data-open-bug-tab-from-act="1" style="margin-left:6px;padding:2px 8px;font-size:11px;">Xem</button>` : ""}
              </td>
            </tr>
          `;
        }).join("");

    panel.innerHTML = `
      <div class="admin-card">
        <div class="admin-card-head" style="margin-bottom:12px;flex-wrap:wrap;gap:10px;">
          <h2 class="admin-title" style="margin:0;">Online hiện tại</h2>
          <button type="button" class="btn-secondary" id="btnRefreshPresenceNow">Làm mới</button>
        </div>

        <div class="activity-section-title-row">
          <span class="activity-section-label">Giáo viên &amp; Quản lý (${allTrackedAccounts.length})</span>
        </div>
        <div class="presence-grid">${accountCardsHtml}</div>

        <div class="activity-section-title-row" style="margin-top:14px;">
          <span class="activity-section-label">BTV (?role=btv · ${sortedBtv.length})</span>
        </div>
        <div class="presence-grid">${btvCardsHtml}</div>
      </div>

      <div class="admin-card" style="margin-top:14px;">
        <div class="admin-card-head" style="margin-bottom:12px;flex-wrap:wrap;gap:10px;">
          <h2 class="admin-title" style="margin:0;">Phiên truy cập BTV (${filteredSessions.length} lượt)</h2>
          <div class="bug-filter-pills">
            <button type="button" class="bug-filter-pill ${btvSessionActionFilter === "ALL" ? "active" : ""}" data-sess-filter="ALL">Tất cả (${allSessions.length})</button>
            <button type="button" class="bug-filter-pill ${btvSessionActionFilter === "downloaded" ? "active" : ""}" data-sess-filter="downloaded">Có tải file (${dlSessionsCount})</button>
            <button type="button" class="bug-filter-pill ${btvSessionActionFilter === "view_only" ? "active" : ""}" data-sess-filter="view_only">Chỉ xem (${viewOnlySessionsCount})</button>
          </div>
        </div>
        <div class="table-responsive">
          <table class="btv-session-table">
            <thead>
              <tr>
                <th>BTV</th>
                <th>Thiết bị</th>
                <th>Vào → Ra</th>
                <th>Thời lượng</th>
                <th>Trạng thái</th>
                <th>Hành vi</th>
                <th>Phạm vi xem</th>
              </tr>
            </thead>
            <tbody>${sessionRowsHtml}</tbody>
          </table>
        </div>
      </div>

      <div class="admin-card" style="margin-top:14px;">
        <div class="admin-card-head" style="margin-bottom:${isActivityDetailLogExpanded ? "12px" : "0"};flex-wrap:wrap;gap:10px;cursor:pointer;" id="adminActivityDetailToggleHead">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <h2 class="admin-title" style="margin:0;">Nhật ký thao tác chi tiết (${logs.length})</h2>
          </div>
          <button type="button" class="btn-secondary" id="btnToggleDetailLogs" style="padding:5px 11px;font-size:12px;">
            ${isActivityDetailLogExpanded ? "▴ Thu gọn" : "▾ Xem chi tiết"}
          </button>
        </div>
        <div class="${isActivityDetailLogExpanded ? "" : "hidden"}" id="adminActivityDetailWrap">
          <div class="bug-filter-pills" style="margin-bottom:10px;">
            <button type="button" class="bug-filter-pill ${activityRoleFilter === "ALL" ? "active" : ""}" data-act-filter="ALL">Tất cả (${countsByRole.ALL})</button>
            <button type="button" class="bug-filter-pill ${activityRoleFilter === "teacher" ? "active" : ""}" data-act-filter="teacher">Giáo viên (${countsByRole.teacher})</button>
            <button type="button" class="bug-filter-pill ${activityRoleFilter === "btv" ? "active" : ""}" data-act-filter="btv">BTV (${countsByRole.btv})</button>
            <button type="button" class="bug-filter-pill ${activityRoleFilter === "admin" ? "active" : ""}" data-act-filter="admin">Quản lý (${countsByRole.admin})</button>
          </div>
          <div class="table-responsive" style="max-height:420px;overflow-y:auto;">
            <table class="act-compact-log-table">
              <thead>
                <tr>
                  <th style="width:118px;">Thời gian</th>
                  <th style="width:190px;">Nhân sự</th>
                  <th style="width:210px;">Thao tác</th>
                  <th>Chi tiết</th>
                </tr>
              </thead>
              <tbody>${logsHtml}</tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    const btnRef = document.getElementById("btnRefreshPresenceNow");
    if (btnRef) {
      btnRef.onclick = async () => {
        btnRef.disabled = true;
        btnRef.textContent = "...";
        await fetchCloudDb(true);
      };
    }

    const headDetail = document.getElementById("adminActivityDetailToggleHead");
    if (headDetail) {
      headDetail.onclick = () => {
        isActivityDetailLogExpanded = !isActivityDetailLogExpanded;
        renderAdminActivityPanel();
      };
    }

    panel.querySelectorAll("[data-sess-filter]").forEach(btn => {
      btn.onclick = () => {
        btvSessionActionFilter = btn.dataset.sessFilter;
        renderAdminActivityPanel();
      };
    });

    panel.querySelectorAll("[data-act-filter]").forEach(btn => {
      btn.onclick = () => {
        activityRoleFilter = btn.dataset.actFilter;
        renderAdminActivityPanel();
      };
    });

    panel.querySelectorAll("[data-open-bug-tab-from-act]").forEach(btn => {
      btn.onclick = () => {
        activeAdminTab = "bugs";
        renderAdminDashboard();
      };
    });
  }

  function renderAdminDashboard() {
    // 0. Sync Round Switcher & Render Compact KPI Strip & BTV Presence Monitor
    syncRoundSwitcherUI();
    const adminRoundBar = document.querySelector(".admin-round-bar");
    if (adminRoundBar) {
      adminRoundBar.classList.toggle("hidden", activeAdminTab === "bugs" || activeAdminTab === "activity");
    }
    const kpiBar = document.getElementById("adminKpiBar");
    if (kpiBar) {
      kpiBar.classList.toggle("hidden", activeAdminTab === "synthesis" || activeAdminTab === "bugs" || activeAdminTab === "activity");
    }
    renderAdminKpiBar();
    renderBtvPresenceMonitor();

    // Normalize legacy teacher-id tab state
    const isTeacherTabId = (db.teachers || []).some(t => t.id === activeAdminTab);
    if (isTeacherTabId) {
      activeDossierTeacherId = activeAdminTab;
      activeAdminTab = "dossier";
    }

    const onlineCount = (btvPresenceRecords || []).filter(isViewerOnline).length;
    const teacherOnlineCount = (db.teachers || []).filter(t => getEffectiveAccountPresence(t).isOnline).length;
    const totalOnlinePeople = teacherOnlineCount + onlineCount;
    const openBugsCount = (db.bugReports || []).filter(b => b && b.status !== "resolved").length;
    const roundLessons = getLessonsForRound(activeRound);
    const roundSynthReports = getSynthesisReportsForRound(activeRound);

    // 1. Render Focused Sidebar Menu Items
    const tabBar = document.getElementById("adminDossierTabBar");
    if (tabBar) {
      tabBar.innerHTML = "";
      const navItems = [
        {
          id: "matrix",
          label: "Tiến độ nộp bài",
          badge: `${roundLessons.length} bài`,
          live: false
        },
        {
          id: "comparison",
          label: "Nhận xét theo Bài",
          badge: "GV / Slide",
          live: false
        },
        {
          id: "dossier",
          label: "Hồ sơ từng Giáo viên",
          badge: `${(db.teachers || []).length} GV`,
          live: false
        },
        {
          id: "synthesis",
          label: "Báo cáo BTV",
          badge: onlineCount > 0 ? `${onlineCount} online` : `${roundSynthReports.length} bài`,
          live: onlineCount > 0
        },
        {
          id: "bugs",
          label: "Báo lỗi từ GV",
          badge: openBugsCount > 0 ? `${openBugsCount} mới` : `${(db.bugReports || []).length}`,
          live: openBugsCount > 0
        },
        {
          id: "activity",
          label: "Hoạt động & Online",
          badge: totalOnlinePeople > 0 ? `${totalOnlinePeople} online` : `${(db.activityLogs || []).length}`,
          live: totalOnlinePeople > 0
        }
      ];

      navItems.forEach(item => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "admin-nav-btn" + (activeAdminTab === item.id ? " active" : "");
        btn.innerHTML = `<span>${item.label}</span><span class="admin-nav-badge${item.live ? " live" : ""}">${item.badge}</span>`;
        btn.addEventListener("click", () => {
          activeAdminTab = item.id;
          if (item.id === "dossier" && !activeDossierTeacherId && db.teachers && db.teachers.length > 0) {
            activeDossierTeacherId = db.teachers[0].id;
          }
          renderAdminDashboard();
        });
        tabBar.appendChild(btn);
      });
    }

    const panelMatrix = document.getElementById("adminPanelMatrix");
    const panelComparison = document.getElementById("adminPanelComparison");
    const panelDossier = document.getElementById("adminPanelTeacherDossier");
    const panelSynthesis = document.getElementById("adminPanelSynthesis");
    const panelBugs = document.getElementById("adminPanelBugs");
    const panelActivity = document.getElementById("adminPanelActivity");

    if (panelMatrix) panelMatrix.classList.toggle("hidden", activeAdminTab !== "matrix");
    if (panelComparison) panelComparison.classList.toggle("hidden", activeAdminTab !== "comparison");
    if (panelDossier) panelDossier.classList.toggle("hidden", activeAdminTab !== "dossier");
    if (panelSynthesis) panelSynthesis.classList.toggle("hidden", activeAdminTab !== "synthesis");
    if (panelBugs) panelBugs.classList.toggle("hidden", activeAdminTab !== "bugs");
    if (panelActivity) panelActivity.classList.toggle("hidden", activeAdminTab !== "activity");

    if (activeAdminTab === "synthesis") {
      renderAdminSynthesisEditor();
      return;
    }

    if (activeAdminTab === "bugs") {
      renderBugReportsPanelInto("adminPanelBugs");
      return;
    }

    if (activeAdminTab === "activity") {
      renderAdminActivityPanel();
      return;
    }

    if (activeAdminTab === "matrix") {
      const matrixTable = document.getElementById("progressMatrixTable");
      let thead = `<thead><tr><th>Giáo viên</th><th>PIN</th>`;
      roundLessons.forEach(l => {
        thead += `<th>${escapeHtml(l.code)} — ${escapeHtml(l.title)}</th>`;
      });
      thead += `</tr></thead>`;

      let tbody = `<tbody>`;
      db.teachers.forEach(t => {
        tbody += `<tr><td><strong>${escapeHtml(t.name)}</strong></td><td><code>${escapeHtml(t.pin)}</code></td>`;
        roundLessons.forEach(l => {
          const rev = findTeacherLessonReview(t, l.id);
          const hasContent = hasReviewContent(rev);
          let statusClass = "empty";
          let statusLabel = "Chưa gõ";
          if (rev && rev.status === "submitted" && hasContent) {
            statusClass = "done";
            statusLabel = "Đã nộp";
          } else if (hasContent) {
            statusClass = "draft";
            statusLabel = "Đang soạn";
          }
          tbody += `<td>
            <button type="button" class="matrix-cell-btn ${statusClass}" data-inspect-gv="${t.id}" data-inspect-lesson="${l.id}" title="Bấm xem chi tiết nhận xét của Cô ${escapeHtml(t.name)}">
              ${statusLabel}
            </button>
          </td>`;
        });
        tbody += `</tr>`;
      });
      tbody += `</tbody>`;
      matrixTable.innerHTML = thead + tbody;

      matrixTable.querySelectorAll("[data-inspect-gv]").forEach(btn => {
        btn.addEventListener("click", () => {
          openQuickInspectModal(btn.dataset.inspectGv, btn.dataset.inspectLesson);
        });
      });
    } else if (activeAdminTab === "comparison") {
      // Populate Lesson Switcher for Comparison View
      const lessonSel = document.getElementById("adminLessonSelect");
      if (!adminSelectedLessonId || !roundLessons.some(l => l.id === adminSelectedLessonId)) {
        adminSelectedLessonId = (roundLessons[0] && roundLessons[0].id) || currentLessonId;
      }
      if (lessonSel) {
        lessonSel.innerHTML = "";
        roundLessons.forEach(l => {
          const opt = document.createElement("option");
          opt.value = l.id;
          opt.textContent = `${l.code} — ${l.title} (${l.totalSlides || 0} slide)`;
          lessonSel.appendChild(opt);
        });
        lessonSel.value = adminSelectedLessonId;
        lessonSel.onchange = () => {
          adminSelectedLessonId = lessonSel.value;
          renderAdminDashboard();
        };
      }

      const lesson = roundLessons.find(l => l.id === adminSelectedLessonId) || getCurrentLesson();
      const titleEl = document.getElementById("adminComparisonTitle");
      if (titleEl) {
        titleEl.textContent = `Nhận xét — Bài ${lesson.code}: ${lesson.title}`;
      }

      const filterSel = document.getElementById("adminTeacherFilter");
      const curVal = filterSel ? (filterSel.value || "ALL") : "ALL";
      if (filterSel) {
        filterSel.innerHTML = `<option value="ALL">Tất cả Giáo viên</option>`;
        db.teachers.forEach(t => {
          const opt = document.createElement("option");
          opt.value = t.id;
          opt.textContent = t.name;
          filterSel.appendChild(opt);
        });
        filterSel.value = curVal;
      }

      // View mode toggle buttons (By Teacher vs By Slide vs Version Compare)
      const btnByTeacher = document.getElementById("btnCompViewByTeacher");
      const btnBySlide = document.getElementById("btnCompViewBySlide");
      const btnByCompare = document.getElementById("btnCompViewCompare");
      if (btnByTeacher) {
        btnByTeacher.classList.toggle("active", adminComparisonViewMode === "teacher");
        btnByTeacher.onclick = () => {
          adminComparisonViewMode = "teacher";
          renderAdminDashboard();
        };
      }
      if (btnBySlide) {
        btnBySlide.classList.toggle("active", adminComparisonViewMode === "slide");
        btnBySlide.onclick = () => {
          adminComparisonViewMode = "slide";
          renderAdminDashboard();
        };
      }
      if (btnByCompare) {
        btnByCompare.classList.toggle("active", adminComparisonViewMode === "compare");
        btnByCompare.onclick = () => {
          adminComparisonViewMode = "compare";
          renderAdminDashboard();
        };
      }

      const teacherFilterGroup = filterSel ? filterSel.closest(".comp-control-group") : null;
      if (teacherFilterGroup) {
        teacherFilterGroup.classList.toggle("hidden", adminComparisonViewMode === "compare");
      }

      const grid = document.getElementById("adminComparisonGrid");
      grid.innerHTML = "";
      if (adminComparisonViewMode === "compare") {
        grid.className = "btv-compare-view";
        grid.style.padding = "4px 0 0 0";
        renderVersionComparisonInto(grid, lesson.code);
        return;
      }
      grid.style.padding = "";
      grid.className = adminComparisonViewMode === "slide"
        ? "admin-slides-comparison-grid"
        : "admin-comparison-grid";

      const selectedTeacherObj = curVal === "ALL" ? null : (db.teachers || []).find(t => t.id === curVal);
      const lessonReviews = db.reviews.filter(r => {
        if (r.lessonId !== lesson.id || r.teacherId === "admin") return false;
        if (curVal === "ALL") return true;
        if (r.teacherId === curVal) return true;
        if (selectedTeacherObj && r.teacherName) {
          const rn = r.teacherName.trim().toLowerCase();
          const tn = selectedTeacherObj.name.trim().toLowerCase();
          return rn === tn || rn.includes(tn) || tn.includes(rn);
        }
        return false;
      });

      if (adminComparisonViewMode === "slide") {
        renderComparisonBySlide(grid, lesson, lessonReviews);
        return;
      }

      CRITERIA_META.forEach((cm, idx) => {
        const box = document.createElement("div");
        box.className = "admin-crit-box";
        const colors = [
          { bg: "#ECFDF5", text: "#065F46" },
          { bg: "#FFFBEB", text: "#92400E" },
          { bg: "#FFF1F2", text: "#9D174D" },
          { bg: "#FFE4E6", text: "#881337" }
        ][idx];

        let itemsHtml = "";
        lessonReviews.forEach(r => {
          const cData = r.criteria[cm.key];
          if (!cData) return;
          const pts = ensureCriterionPoints(cData).filter(
            p => p.text.trim().length > 0 || (p.images && p.images.length > 0)
          );
          if (pts.length === 0) return;

          const ptsHtml = pts
            .map((pt, pIdx) => {
              const sBadge = pt.slide ? `<span class="slide-tag-chip">Slide ${escapeHtml(pt.slide)}</span>` : `<span class="slide-tag-chip">Chung</span>`;
              const imgs = (pt.images || [])
                .map(src => `<div class="attached-thumb-wrap"><img src="${src}" data-preview-img="${src}" alt="Ảnh"></div>`)
                .join("");
              return `
                <div style="padding:6px 8px;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:6px;margin-top:4px;">
                  <div style="display:flex;align-items:center;gap:6px;margin-bottom:4px;">
                    <strong style="font-size:11.5px;color:#475569;">Ý ${pIdx + 1}:</strong>
                    ${sBadge}
                  </div>
                  <div class="teacher-review-text">${escapeHtml(pt.text)}</div>
                  ${imgs ? `<div class="attached-images-list" style="margin-top:6px;">${imgs}</div>` : ""}
                </div>
              `;
            })
            .join("");

          itemsHtml += `
            <div class="teacher-review-item">
              <div class="teacher-review-meta">
                <span class="teacher-review-name">${escapeHtml(r.teacherName)} (${pts.length} ý)</span>
              </div>
              ${ptsHtml}
            </div>
          `;
        });

        if (!itemsHtml) itemsHtml = `<p style="font-size:12.5px;color:#64748B;">Chưa có ý kiến.</p>`;

        box.innerHTML = `
          <div class="admin-crit-box-head" style="background:${colors.bg};color:${colors.text};">
            ${escapeHtml(cm.title)}
          </div>
          <div class="admin-crit-list">${itemsHtml}</div>
        `;

        box.querySelectorAll("[data-preview-img]").forEach(imgEl => {
          imgEl.addEventListener("click", () => {
            document.getElementById("lightboxImg").src = imgEl.dataset.previewImg;
            document.getElementById("lightboxDialog").showModal();
          });
        });

        grid.appendChild(box);
      });
    } else {
      // 3. Teacher Dossier View (BTV-style Excel Sheet Tabs + 5-column Table per Teacher)
      if (panelMatrix) panelMatrix.classList.add("hidden");
      if (panelDossier) panelDossier.classList.remove("hidden");

      const teacher = (db.teachers || []).find(t => t.id === activeDossierTeacherId) || (db.teachers || [])[0];
      if (!teacher || !panelDossier) return;
      activeDossierTeacherId = teacher.id;

      const lessonsList = roundLessons;
      if (!activeDossierLessonId || !lessonsList.some(l => l.id === activeDossierLessonId)) {
        activeDossierLessonId = lessonsList[0] ? lessonsList[0].id : null;
      }

      // Build inner selector pills for the 6 teachers
      let selectorHtml = `<div class="dossier-teacher-selector" role="tablist" aria-label="Chọn giáo viên để xem hồ sơ">`;
      (db.teachers || []).forEach(t => {
        const subCount = lessonsList.filter(l => {
          const rev = findTeacherLessonReview(t, l.id);
          return rev && rev.status === "submitted" && hasReviewContent(rev);
        }).length;
        const shortName = t.name.split(" ").slice(-2).join(" ");
        const isActive = t.id === teacher.id;
        selectorHtml += `
          <button type="button" class="dossier-teacher-pill${isActive ? " active" : ""}" data-select-dossier-gv="${escapeHtml(t.id)}">
            Cô ${escapeHtml(shortName)}
            <span class="admin-tab-pill">${subCount}/${lessonsList.length}</span>
          </button>
        `;
      });
      selectorHtml += `</div>`;

      let submittedCount = 0;
      let draftCount = 0;
      let totalPoints = 0;
      const lessonMetaById = new Map();

      lessonsList.forEach(l => {
        const r = findTeacherLessonReview(teacher, l.id);
        const hasContent = hasReviewContent(r);
        const isSubmitted = Boolean(r && r.status === "submitted" && hasContent);
        if (isSubmitted) {
          submittedCount++;
        } else if (hasContent) {
          draftCount++;
        }

        const critCounts = {};
        let lessonTotalPts = 0;
        CRITERIA_META.forEach(cm => {
          let pts = [];
          if (r && r.criteria && r.criteria[cm.key]) {
            pts = ensureCriterionPoints(r.criteria[cm.key]).filter(
              p => (p.text && p.text.trim().length > 0) || (p.images && p.images.length > 0)
            );
          }
          critCounts[cm.key] = pts;
          lessonTotalPts += pts.length;
        });
        totalPoints += lessonTotalPts;
        lessonMetaById.set(l.id, {
          review: r,
          hasContent,
          isSubmitted,
          critCounts,
          lessonTotalPts
        });
      });

      // Build Excel-style Sheet Tabs for each lesson
      let sheetTabsHtml = `<div class="btv-sheet-tabs-bar dossier-sheet-tabs-bar" role="tablist" aria-label="Các bài giảng của giáo viên">`;
      lessonsList.forEach(l => {
        const meta = lessonMetaById.get(l.id);
        const isSheetActive = l.id === activeDossierLessonId;
        let tabStateClass = "empty";
        let tabStateText = "0 ý";
        if (meta.isSubmitted) {
          tabStateClass = "done";
          tabStateText = `${meta.lessonTotalPts} ý`;
        } else if (meta.hasContent) {
          tabStateClass = "draft";
          tabStateText = `${meta.lessonTotalPts} ý`;
        }
        sheetTabsHtml += `
          <button type="button" class="btv-sheet-tab${isSheetActive ? " active" : ""}" data-select-dossier-lesson="${escapeHtml(l.id)}">
            <span>${escapeHtml(l.code)}</span>
            <span class="dossier-sheet-tab-badge ${tabStateClass}">${tabStateText}</span>
          </button>
        `;
      });
      sheetTabsHtml += `</div>`;

      const activeLesson = lessonsList.find(l => l.id === activeDossierLessonId) || lessonsList[0];
      let sheetCardHtml = "";

      if (activeLesson) {
        const meta = lessonMetaById.get(activeLesson.id);
        let statusBadge = `<span class="hero-stat-badge" style="background:#F1F5F9;color:#64748B;">Chưa nhận xét</span>`;
        if (meta.isSubmitted) {
          statusBadge = `<span class="hero-stat-badge done">Đã nộp</span>`;
        } else if (meta.hasContent) {
          statusBadge = `<span class="hero-stat-badge draft">Đang soạn</span>`;
        }

        const shortTeacherName = teacher.name.split(" ").slice(-2).join(" ");
        const resolveDossierImg = (raw) => {
          const v = String(raw || "").trim();
          if (!v) return "";
          return /^(data:|https?:|\/|data\/)/i.test(v) ? v : `data/slide_imgs/${v}`;
        };

        let tableRowsHtml = "";
        CRITERIA_META.forEach((cm, cIdx) => {
          const stt = cIdx + 1;
          const critClass = `c${stt}`;
          const pts = meta.critCounts[cm.key] || [];

          if (pts.length === 0) {
            tableRowsHtml += `
              <tr class="btv-row-${critClass} btv-group-first btv-group-last">
                <td class="btv-merged-stt">${stt}</td>
                <td class="cell-crit btv-merged-crit">
                  <span class="btv-crit-badge ${critClass}">${escapeHtml(cm.title)}</span>
                </td>
                <td><span class="dossier-no-opinion">Không có ý kiến</span></td>
                <td><span class="dossier-muted-dash">—</span></td>
                <td style="text-align: center;"><span class="dossier-muted-dash">—</span></td>
              </tr>
            `;
            return;
          }

          const span = pts.length;
          pts.forEach((pt, pIdx) => {
            const isFirst = pIdx === 0;
            const isLast = pIdx === span - 1;
            const mergedCols = isFirst
              ? `<td rowspan="${span}" class="btv-merged-stt">${stt}</td>
                 <td rowspan="${span}" class="cell-crit btv-merged-crit">
                   <span class="btv-crit-badge ${critClass}">${escapeHtml(cm.title)}</span>
                 </td>`
              : "";

            const contentHtml = (pt.text && pt.text.trim())
              ? formatBtvBullets(pt.text)
              : `<span class="dossier-muted-dash">(Chỉ đính kèm ảnh minh họa)</span>`;

            const slideNum = pt.slide ? String(pt.slide).trim() : "";
            let slideTitleText = "";
            if (slideNum && Array.isArray(activeLesson.slides)) {
              const foundSlide =
                activeLesson.slides.find(s => String(s.so ?? s.number) === slideNum) ||
                activeLesson.slides[Number(slideNum) - 1];
              if (foundSlide && (foundSlide.tieuDe || foundSlide.title)) {
                slideTitleText = foundSlide.tieuDe || foundSlide.title;
              }
            }

            const evidenceHtml = slideNum
              ? `<ul class="btv-text-bullet"><li><strong>Slide ${escapeHtml(slideNum)}</strong>${slideTitleText ? `: ${escapeHtml(slideTitleText)}` : ""}</li></ul>`
              : `<ul class="btv-text-bullet"><li>Nhận xét chung toàn bài</li></ul>`;

            const imgs = (pt.images || []).map(resolveDossierImg).filter(Boolean);
            const capLabel = slideNum ? `Slide ${slideNum}` : "Nhận xét chung";
            const lbTitle = `Cô ${shortTeacherName} · ${activeLesson.code} — ${cm.title} (${capLabel})`;

            let imgCellHtml = `<span class="dossier-empty-img">Không đính kèm ảnh</span>`;
            if (imgs.length > 0) {
              imgCellHtml = `<div class="dossier-multi-thumbs">` + imgs.map(src => `
                <div class="btv-thumb-wrap">
                  <img src="${escapeHtml(src)}" alt="${escapeHtml(capLabel)}" class="btv-slide-thumb" data-full-src="${escapeHtml(src)}" data-title="${escapeHtml(lbTitle)}">
                  <span class="btv-slide-cap">${escapeHtml(capLabel)}</span>
                  <span class="btv-thumb-hint">Bấm ảnh để phóng to</span>
                </div>
              `).join("") + `</div>`;
            }

            tableRowsHtml += `
              <tr class="btv-row-${critClass} ${isFirst ? "btv-group-first" : "btv-group-sub"}${isLast ? " btv-group-last" : ""}">
                ${mergedCols}
                <td>${contentHtml}</td>
                <td>${evidenceHtml}</td>
                <td style="text-align: center;">${imgCellHtml}</td>
              </tr>
            `;
          });
        });

        sheetCardHtml = `
          ${sheetTabsHtml}
          <div class="btv-excel-card dossier-excel-card">
            <div class="dossier-sheet-info-bar">
              <div class="dossier-sheet-info-left">
                <span class="dossier-lesson-code">${escapeHtml(activeLesson.code)}</span>
                <span class="dossier-lesson-grade">${escapeHtml(activeLesson.grade)}</span>
                <h4 class="dossier-lesson-title">${escapeHtml(activeLesson.title)}</h4>
                ${statusBadge}
                <span class="dossier-sheet-points-count">${meta.lessonTotalPts} ý nhận xét</span>
              </div>
              <a href="${escapeHtml(activeLesson.editorUrl || "#")}" target="_blank" rel="noopener" class="btn-dossier-open-tab">
                ↗ Mở Slide trên HD Tương tác
              </a>
            </div>
            <div class="table-responsive">
              <table class="btv-excel-table dossier-btv-table">
                <thead>
                  <tr>
                    <th style="width: 55px; text-align: center;">STT</th>
                    <th style="width: 210px;">Tiêu chí đánh giá</th>
                    <th style="min-width: 360px;">Nội dung</th>
                    <th style="width: 260px;">Dẫn chứng slide cụ thể</th>
                    <th style="width: 290px; text-align: center;">Hình ảnh minh họa slide</th>
                  </tr>
                </thead>
                <tbody>
                  ${tableRowsHtml}
                </tbody>
              </table>
            </div>
          </div>
        `;
      }

      panelDossier.innerHTML = `
        ${selectorHtml}
        <div class="teacher-dossier-hero">
          <div class="dossier-hero-left">
            <div>
              <h3 class="dossier-hero-name">Cô ${escapeHtml(teacher.name)}</h3>
              <p class="dossier-hero-meta">
                Mã GV: <code>${escapeHtml(teacher.id)}</code> · Mã PIN: <code>${escapeHtml(teacher.pin)}</code> · Tổng đóng góp: <strong>${totalPoints} ý nhận xét</strong>
              </p>
            </div>
          </div>
          <div class="dossier-hero-stats">
            <span class="hero-stat-badge done">Đã nộp: ${submittedCount}/${lessonsList.length} bài</span>
            <span class="hero-stat-badge draft">Đang soạn: ${draftCount} bài</span>
            <button type="button" class="btn-act-as-teacher" id="btnActAsTeacher">
              Đăng nhập xem trực tiếp
            </button>
          </div>
        </div>

        <div class="dossier-btv-sheet-wrap">
          ${sheetCardHtml}
        </div>
      `;

      panelDossier.querySelectorAll("[data-select-dossier-gv]").forEach(btn => {
        btn.addEventListener("click", () => {
          activeDossierTeacherId = btn.dataset.selectDossierGv;
          activeAdminTab = "dossier";
          renderAdminDashboard();
        });
      });

      panelDossier.querySelectorAll("[data-select-dossier-lesson]").forEach(btn => {
        btn.addEventListener("click", () => {
          activeDossierLessonId = btn.dataset.selectDossierLesson;
          activeAdminTab = "dossier";
          renderAdminDashboard();
        });
      });

      const actBtn = document.getElementById("btnActAsTeacher");
      if (actBtn) {
        actBtn.addEventListener("click", () => {
          currentUser = { id: teacher.id, name: teacher.name, role: "teacher" };
          localStorage.setItem(SESSION_KEY, JSON.stringify(currentUser));
          isAdminView = false;
          renderAll();
        });
      }

      panelDossier.querySelectorAll(".btv-slide-thumb").forEach(imgEl => {
        imgEl.addEventListener("click", () => {
          openImageLightbox(imgEl.dataset.fullSrc, imgEl.dataset.title);
        });
      });
    }
  }

  const adminFilter = document.getElementById("adminTeacherFilter");
  if (adminFilter) {
    adminFilter.addEventListener("change", renderAdminDashboard);
  }

  const btnRefreshCloud = document.getElementById("btnRefreshCloud");
  if (btnRefreshCloud) {
    btnRefreshCloud.addEventListener("click", async () => {
      const orig = btnRefreshCloud.textContent;
      btnRefreshCloud.textContent = "Đang tải...";
      await fetchCloudDb(true);
      btnRefreshCloud.textContent = "Đã cập nhật mới nhất";
      setTimeout(() => { btnRefreshCloud.textContent = orig; }, 1800);
    });
  }

  const btnToggleAdmin = document.getElementById("btnToggleAdmin");
  if (btnToggleAdmin) {
    btnToggleAdmin.addEventListener("click", async () => {
      if (!hasAdminPrivilege(currentUser)) return;
      if (isAdminPreviewingBtv) {
        isAdminPreviewingBtv = false;
        isAdminView = true;
        clearBtvUrlParam();
      } else {
        isAdminView = !isAdminView;
      }
      renderAll();
      if (isAdminView) {
        await fetchCloudDb(true);
      }
    });
  }

  function exportExcelFromBrowser() {
    // Pure client-side Excel (.xls HTML workbook compatible with Excel/Numbers/Google Sheets) fallback for static hosting
    let sheetsHtml = "";
    const critMeta = [
      { stt: "1", label: "1. Điểm ưng ý", key: "ung_y", bg: "#DCFCE7", fg: "#065F46" },
      { stt: "2", label: "2. Điểm cần làm rõ", key: "chua_hieu", bg: "#FEF3C7", fg: "#92400E" },
      { stt: "3", label: "3. Đề xuất cải tiến", key: "cai_tien", bg: "#DBEAFE", fg: "#1E40AF" },
      { stt: "4", label: "4. Khó khăn khi dạy", key: "kho_khan", bg: "#FFE4E6", fg: "#9F1239" }
    ];

    getLessonsForRound(activeRound).forEach(lesson => {
      const lessonRevs = (db.reviews || []).filter(r => r.lessonId === lesson.id && r.teacherId !== "admin");
      let rowsHtml = "";
      critMeta.forEach(cm => {
        const texts = [];
        const slideSet = new Set();
        lessonRevs.forEach(r => {
          const cObj = (r.criteria && r.criteria[cm.key]) || {};
          ensureCriterionPoints(cObj);
          const txt = (cObj.text || "").trim();
          if (txt) {
            texts.push(`<b>[${escapeHtml(r.teacherName)}]:</b><br>${escapeHtml(txt).replace(/\n/g, "<br>")}`);
          }
          (cObj.slides || []).forEach(s => slideSet.add(s));
        });
        const finalTxt = texts.length ? texts.join("<br><br>") : "(Chưa có nhận xét)";
        const finalSlides = slideSet.size ? Array.from(slideSet).sort((a, b) => a - b).map(s => `Slide ${s}`).join(", ") : "—";
        rowsHtml += `
          <tr>
            <td style="border:1px solid #CBD5E1;padding:10px;text-align:center;font-weight:bold;background:${cm.bg};color:${cm.fg};">${cm.stt}</td>
            <td style="border:1px solid #CBD5E1;padding:10px;font-weight:bold;background:${cm.bg};color:${cm.fg};">${escapeHtml(cm.label)}</td>
            <td style="border:1px solid #CBD5E1;padding:10px;vertical-align:top;">${finalTxt}</td>
            <td style="border:1px solid #CBD5E1;padding:10px;vertical-align:top;">${escapeHtml(finalSlides)}</td>
          </tr>
        `;
      });

      sheetsHtml += `
        <table style="border-collapse:collapse;width:100%;font-family:Arial,sans-serif;margin-bottom:28px;">
          <tr>
            <td colspan="4" style="background:#1E293B;color:#FFFFFF;font-size:14pt;font-weight:bold;padding:12px;">
              TỔNG HỢP NHẬN XÉT BÀI ${escapeHtml(lesson.code)}: ${escapeHtml(lesson.title.toUpperCase())} (${escapeHtml(lesson.grade || "")})
            </td>
          </tr>
          <tr>
            <td colspan="4" style="background:#EFF6FF;color:#1E3A8A;font-weight:bold;padding:8px;">
              Link bài giảng: ${escapeHtml(lesson.editorUrl || "")}
            </td>
          </tr>
          <tr>
            <th style="background:#1E3A8A;color:#FFFFFF;border:1px solid #CBD5E1;padding:10px;width:50px;">STT</th>
            <th style="background:#1E3A8A;color:#FFFFFF;border:1px solid #CBD5E1;padding:10px;width:180px;">Tiêu chí đánh giá</th>
            <th style="background:#1E3A8A;color:#FFFFFF;border:1px solid #CBD5E1;padding:10px;width:520px;">Nội dung nhận xét tổng hợp từ Giáo viên</th>
            <th style="background:#1E3A8A;color:#FFFFFF;border:1px solid #CBD5E1;padding:10px;width:180px;">Slide dẫn chứng</th>
          </tr>
          ${rowsHtml}
        </table>
      `;
    });

    const docHtml = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40"><head><meta charset="UTF-8"></head><body>${sheetsHtml}</body></html>`;
    const blob = new Blob(["\ufeff", docHtml], { type: "application/vnd.ms-excel;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "TONG_HOP_NHAN_XET_GIAO_VIEN.xls";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  const btnExportExcel = document.getElementById("btnExportExcel");
  if (btnExportExcel) {
    btnExportExcel.addEventListener("click", async () => {
      logUserActivity("export_excel", "Xuất file Excel tổng hợp", "", "");
      try {
        const res = await fetch(`/api/export-excel?lessonId=${encodeURIComponent(currentLessonId)}`);
        if (res.ok && (res.headers.get("content-type") || "").includes("spreadsheetml")) {
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = "TONG_HOP_NHAN_XET_GIAO_VIEN.xlsx";
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 2000);
          return;
        }
      } catch (e) {}
      exportExcelFromBrowser();
    });
  }

  function setupDialogs() {
    document.querySelectorAll("dialog").forEach(dialog => {
      dialog.addEventListener("close", () => {
        dialog.returnValue = "";
      });
      if (!("closedBy" in HTMLDialogElement.prototype)) {
        dialog.addEventListener("click", event => {
          if (event.target !== dialog) return;
          const rect = dialog.getBoundingClientRect();
          const isDialogContent =
            rect.top <= event.clientY &&
            event.clientY <= rect.top + rect.height &&
            rect.left <= event.clientX &&
            event.clientX <= rect.left + rect.width;
          if (isDialogContent) return;
          dialog.close();
        });
      }
    });

    document.querySelectorAll("[data-close-dialog]").forEach(btn => {
      btn.addEventListener("click", () => {
        const dlg = document.getElementById(btn.dataset.closeDialog);
        if (dlg) dlg.close();
      });
    });
  }

  function isTeacherPinValid(teacher, enteredPin) {
    if (!teacher) return false;
    const ep = String(enteredPin).trim();
    const savedPin = String(teacher.pin).trim();
    if (savedPin === ep) return true;
    if (Array.isArray(teacher.pins) && teacher.pins.some(p => String(p).trim() === ep)) return true;

    // Direct fallback strictly scoped to canonical teacher accounts:
    const tid = teacher.id || "";
    const name = (teacher.name || "").toLowerCase();
    if ((tid === "gv-tientt" || name.includes("triệu thị tiên")) && ep === "1111") return true;
    if ((tid === "gv-tunm" || name.includes("tô phương diễm")) && ep === "2222") return true;
    if ((tid === "gv-ngan" || name.includes("đinh thi hương")) && ep === "3333") return true;
    if ((tid === "gv-mai" || name.includes("phạm mỹ linh")) && ep === "4444") return true;
    if ((tid === "gv-huong" || name.includes("nguyễn minh tú")) && (ep === "5555" || ep === "2222")) return true;
    if ((tid === "gv-lananh" || name.includes("lê thị lan anh")) && (ep === "6666" || ep === "3333" || ep === "2222" || ep === "7777" || ep === "1111")) return true;

    return false;
  }

  function setupAuthPortal() {
    const tabTeacher = document.getElementById("authTabTeacher");
    const tabAdmin = document.getElementById("authTabAdmin");
    const formTeacher = document.getElementById("formTeacherLogin");
    const formAdmin = document.getElementById("formAdminLogin");
    const errTeacher = document.getElementById("authTeacherError");
    const errAdmin = document.getElementById("authAdminError");

    if (tabTeacher && tabAdmin && formTeacher && formAdmin) {
      tabTeacher.addEventListener("click", () => {
        tabTeacher.classList.add("active");
        tabTeacher.setAttribute("aria-selected", "true");
        tabAdmin.classList.remove("active");
        tabAdmin.setAttribute("aria-selected", "false");
        formTeacher.classList.remove("hidden");
        formAdmin.classList.add("hidden");
        if (errTeacher) errTeacher.classList.add("hidden");
        if (errAdmin) errAdmin.classList.add("hidden");
      });

      tabAdmin.addEventListener("click", () => {
        tabAdmin.classList.add("active");
        tabAdmin.setAttribute("aria-selected", "true");
        tabTeacher.classList.remove("active");
        tabTeacher.setAttribute("aria-selected", "false");
        formAdmin.classList.remove("hidden");
        formTeacher.classList.add("hidden");
        if (errTeacher) errTeacher.classList.add("hidden");
        if (errAdmin) errAdmin.classList.add("hidden");
        const adminPin = document.getElementById("authAdminPin");
        if (adminPin) adminPin.focus();
      });

      formTeacher.addEventListener("submit", e => {
        e.preventDefault();
        const sel = document.getElementById("authSelectTeacher");
        const pinInp = document.getElementById("authTeacherPin");
        const teacherId = sel ? sel.value : "";
        const enteredPin = pinInp ? pinInp.value.trim() : "";

        if (!teacherId) {
          if (errTeacher) {
            errTeacher.textContent = "Vui lòng chọn tên Giáo viên của bạn.";
            errTeacher.classList.remove("hidden");
          }
          return;
        }

        const found = (db.teachers || []).find(t => t.id === teacherId);
        if (!found || !isTeacherPinValid(found, enteredPin)) {
          if (errTeacher) {
            errTeacher.textContent = "Mã PIN không chính xác. Vui lòng kiểm tra lại.";
            errTeacher.classList.remove("hidden");
          }
          if (pinInp) {
            pinInp.focus();
            pinInp.select();
          }
          return;
        }

        if (errTeacher) errTeacher.classList.add("hidden");
        currentUser = { id: found.id, name: found.name, role: "teacher" };
        localStorage.setItem(SESSION_KEY, JSON.stringify(currentUser));
        isAdminView = false;
        try { sessionStorage.setItem(`novastars_session_logged_${found.id}`, "1"); } catch (err) {}
        logUserActivity("login", "Đăng nhập hệ thống", "Vai trò: Giáo viên");
        ensureUserHeartbeatStarted();
        renderAll();
      });

      formAdmin.addEventListener("submit", e => {
        e.preventDefault();
        const pinInp = document.getElementById("authAdminPin");
        const enteredPin = pinInp ? pinInp.value.trim() : "";
        const adminPin = (db.meta && db.meta.adminPin) ? String(db.meta.adminPin).trim() : "8888";

        if (enteredPin !== adminPin) {
          if (errAdmin) {
            errAdmin.textContent = "Mã PIN Quản lý không đúng.";
            errAdmin.classList.remove("hidden");
          }
          if (pinInp) {
            pinInp.focus();
            pinInp.select();
          }
          return;
        }

        if (errAdmin) errAdmin.classList.add("hidden");
        currentUser = { id: "admin", name: "Ban Quản lý", role: "admin" };
        localStorage.setItem(SESSION_KEY, JSON.stringify(currentUser));
        isAdminView = true;
        try { sessionStorage.setItem("novastars_session_logged_admin", "1"); } catch (err) {}
        logUserActivity("login", "Đăng nhập hệ thống", "Vai trò: Ban Quản lý");
        ensureUserHeartbeatStarted();
        renderAll();
      });
    }

    const btnSignOut = document.getElementById("btnSignOut");
    if (btnSignOut) {
      btnSignOut.addEventListener("click", () => {
        if (confirm("Bạn có muốn đăng xuất khỏi hệ thống?")) {
          if (currentUser) {
            try { sessionStorage.removeItem(`novastars_session_logged_${currentUser.id}`); } catch (err) {}
            if (currentUser.role === "btv") {
              const btvProf = getBtvViewerProfile();
              try { sessionStorage.removeItem(`novastars_btv_enter_logged_${btvProf.viewerId}`); } catch (err) {}
              logUserActivity("logout", "Thoát trang Báo cáo BTV", btvProf.name || "", "", { keepalive: true, isOnline: false, skipHeartbeat: true });
              sendBtvHeartbeat(false, true);
            } else {
              logUserActivity("logout", "Đăng xuất khỏi hệ thống", "", "", { keepalive: true, isOnline: false });
            }
          }
          if (btvHeartbeatTimer) {
            clearInterval(btvHeartbeatTimer);
            btvHeartbeatTimer = null;
          }
          if (userHeartbeatTimer) {
            clearInterval(userHeartbeatTimer);
            userHeartbeatTimer = null;
          }
          localStorage.removeItem(SESSION_KEY);
          currentUser = null;
          isAdminView = false;
          isAdminPreviewingBtv = false;
          clearBtvUrlParam();
          const teacherPinInp = document.getElementById("authTeacherPin");
          if (teacherPinInp) teacherPinInp.value = "";
          const adminPinInp = document.getElementById("authAdminPin");
          if (adminPinInp) adminPinInp.value = "";
          renderAll();
        }
      });
    }
  }

  function populateAuthTeacherSelect() {
    const sel = document.getElementById("authSelectTeacher");
    if (!sel) return;
    const curVal = sel.value;
    sel.innerHTML = '<option value="" disabled selected>-- Chọn tên của bạn --</option>';
    (db.teachers || []).forEach(t => {
      const opt = document.createElement("option");
      opt.value = t.id;
      opt.textContent = t.name;
      sel.appendChild(opt);
    });
    if (curVal) sel.value = curVal;
  }

  // Manage modal (2 separate tabs + Copy Teacher Table as Image)
  let editingTeacherId = null;
  let editingLessonId = null;

  const tabBtnTeachers = document.getElementById("tabBtnTeachers");
  const tabBtnLessons = document.getElementById("tabBtnLessons");
  const tabPanelTeachers = document.getElementById("tabPanelTeachers");
  const tabPanelLessons = document.getElementById("tabPanelLessons");

  function switchManageTab(tabName) {
    const isTeachers = tabName === "teachers";
    tabBtnTeachers.classList.toggle("active", isTeachers);
    tabBtnTeachers.setAttribute("aria-selected", String(isTeachers));
    tabBtnLessons.classList.toggle("active", !isTeachers);
    tabBtnLessons.setAttribute("aria-selected", String(!isTeachers));
    tabPanelTeachers.classList.toggle("hidden", !isTeachers);
    tabPanelLessons.classList.toggle("hidden", isTeachers);
  }

  if (tabBtnTeachers) tabBtnTeachers.addEventListener("click", () => switchManageTab("teachers"));
  if (tabBtnLessons) tabBtnLessons.addEventListener("click", () => switchManageTab("lessons"));

  const btnOpenManageModal = document.getElementById("btnOpenManageModal");
  if (btnOpenManageModal) {
    btnOpenManageModal.addEventListener("click", () => {
      editingTeacherId = null;
      editingLessonId = null;
      const stEl = document.getElementById("manageSaveStatus");
      if (stEl) stEl.classList.add("hidden");
      switchManageTab("teachers");
      renderManageLists();
      const manageDlg = document.getElementById("manageDialog");
      if (manageDlg) manageDlg.showModal();
    });
  }

  function getSharedAppUrl() {
    return window.location.origin + window.location.pathname;
  }

  const btnCopySharedUrl = document.getElementById("btnCopySharedUrl");
  if (btnCopySharedUrl) {
    btnCopySharedUrl.addEventListener("click", async e => {
      const btn = e.currentTarget;
      try {
        await navigator.clipboard.writeText(getSharedAppUrl());
        btn.textContent = "Đã copy Link!";
        setTimeout(() => { btn.textContent = "Copy Link Web chung"; }, 2000);
      } catch (err) {}
    });
  }

  function buildTeacherPinCardCanvas() {
    const teachers = db.teachers || [];
    const scale = 2;
    const width = 680;
    const rowH = 46;
    const headerH = 128;
    const tableHeadH = 44;
    const footerH = 54;
    const height = headerH + tableHeadH + teachers.length * rowH + footerH;

    const canvas = document.createElement("canvas");
    canvas.width = width * scale;
    canvas.height = height * scale;
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);

    // Background
    ctx.fillStyle = "#FFF5F7";
    ctx.fillRect(0, 0, width, height);

    // Top Banner
    ctx.fillStyle = "#700B33";
    ctx.fillRect(0, 0, width, headerH);

    ctx.fillStyle = "#FB7185";
    ctx.font = "bold 13px 'Be Vietnam Pro', sans-serif";
    ctx.fillText("NOVASTARS · HỆ THỐNG NHẬN XÉT BÀI GIẢNG", 28, 34);

    ctx.fillStyle = "#FFFFFF";
    ctx.font = "bold 22px 'Plus Jakarta Sans', 'Be Vietnam Pro', sans-serif";
    ctx.fillText("BẢNG TÊN & MÃ PIN GIÁO VIÊN", 28, 68);

    ctx.fillStyle = "#FBCFE8";
    ctx.font = "600 14px 'JetBrains Mono', monospace";
    ctx.fillText("Link web: " + getSharedAppUrl(), 28, 102);

    // Table Header
    const tableX = 24;
    const tableW = width - 48;
    const col1W = 64;
    const col3W = 160;
    const col2W = tableW - col1W - col3W;
    let curY = headerH + 12;

    ctx.fillStyle = "#BE185D";
    ctx.fillRect(tableX, curY, tableW, tableHeadH);

    ctx.fillStyle = "#FFFFFF";
    ctx.font = "bold 14px 'Be Vietnam Pro', sans-serif";
    ctx.fillText("STT", tableX + 18, curY + 27);
    ctx.fillText("Họ và tên Giáo viên", tableX + col1W + 16, curY + 27);
    ctx.fillText("Mã PIN đăng nhập", tableX + col1W + col2W + 16, curY + 27);

    curY += tableHeadH;

    // Rows
    teachers.forEach((t, idx) => {
      ctx.fillStyle = idx % 2 === 0 ? "#FFFFFF" : "#FFF1F2";
      ctx.fillRect(tableX, curY, tableW, rowH);

      ctx.strokeStyle = "#FBCFE8";
      ctx.lineWidth = 1;
      ctx.strokeRect(tableX, curY, tableW, rowH);

      // STT
      ctx.fillStyle = "#881337";
      ctx.font = "bold 14px 'JetBrains Mono', monospace";
      ctx.fillText(String(idx + 1), tableX + 24, curY + 29);

      // Teacher Name
      ctx.fillStyle = "#3B0718";
      ctx.font = "bold 15px 'Be Vietnam Pro', sans-serif";
      ctx.fillText(t.name, tableX + col1W + 16, curY + 29);

      // PIN Pill
      const pinX = tableX + col1W + col2W + 16;
      ctx.fillStyle = "#FFE4E6";
      ctx.fillRect(pinX, curY + 9, 96, 28);
      ctx.strokeStyle = "#FDA4AF";
      ctx.strokeRect(pinX, curY + 9, 96, 28);

      ctx.fillStyle = "#BE185D";
      ctx.font = "bold 16px 'JetBrains Mono', monospace";
      ctx.fillText(t.pin, pinX + 24, curY + 29);

      curY += rowH;
    });

    // Footer hint
    ctx.fillStyle = "#475569";
    ctx.font = "500 13px 'Be Vietnam Pro', sans-serif";
    ctx.fillText("Hướng dẫn: Mở link web → Bấm 'Đổi GV' ở góc phải trên cùng → Chọn tên & nhập mã PIN.", 28, curY + 28);

    return canvas;
  }

  const btnCopyCard = document.getElementById("btnCopyTeacherCardImg");
  if (btnCopyCard) {
    btnCopyCard.addEventListener("click", async e => {
      const btn = e.currentTarget;
      const origText = btn.textContent;
      const canvas = buildTeacherPinCardCanvas();

      canvas.toBlob(async blob => {
        if (!blob) return;
        try {
          if (navigator.clipboard && window.ClipboardItem) {
            await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
            btn.textContent = "Đã copy Ảnh! Hãy nhấn Ctrl+V vào ô chat";
            setTimeout(() => { btn.textContent = origText; }, 3000);
            return;
          }
        } catch (err) {}
        // Fallback: show in lightbox so user can right-click copy image
        const titleEl = document.getElementById("lightboxTitle");
        if (titleEl) titleEl.textContent = "Bảng Tên & Mã PIN (Click chuột phải chọn Sao chép hình ảnh)";
        const imgEl = document.getElementById("lightboxImg");
        if (imgEl) imgEl.src = canvas.toDataURL("image/png");
        const dlg = document.getElementById("lightboxDialog");
        if (dlg) dlg.showModal();
      }, "image/png");
    });
  }

  function renderManageLists() {
    const tBox = document.getElementById("manageTeacherList");
    tBox.innerHTML = "";
    db.teachers.forEach((t, tIdx) => {
      const row = document.createElement("div");
      row.className = "manage-item-row";

      if (editingTeacherId === t.id) {
        row.innerHTML = `
          <div class="inline-edit-group">
            <input type="text" class="inline-edit-input" data-edit-t-name value="${escapeHtml(t.name)}" placeholder="Tên giáo viên">
            <input type="text" class="inline-edit-input mono-input" data-edit-t-pin value="${escapeHtml(t.pin)}" placeholder="PIN" style="max-width:76px;">
            <button type="button" class="btn-row-act save" data-save-t>Lưu</button>
            <button type="button" class="btn-row-act" data-cancel-t>Hủy</button>
          </div>
        `;
        const nameInp = row.querySelector("[data-edit-t-name]");
        const pinInp = row.querySelector("[data-edit-t-pin]");
        const saveChanges = () => {
          const newName = nameInp.value.trim();
          const newPin = pinInp.value.trim() || t.pin;
          if (!newName) return;
          t.name = newName;
          t.pin = newPin;
          (db.reviews || []).forEach(r => {
            if (r.teacherId === t.id) r.teacherName = newName;
          });
          if (currentUser && currentUser.id === t.id) {
            currentUser.name = newName;
            localStorage.setItem(SESSION_KEY, JSON.stringify(currentUser));
          }
          editingTeacherId = null;
          persistConfigNow(`Đang cập nhật Cô ${newName} lên Cloud...`);
          renderManageLists();
          renderAll();
        };
        row.querySelector("[data-save-t]").addEventListener("click", saveChanges);
        nameInp.addEventListener("keydown", e => {
          if (e.key === "Enter") {
            e.preventDefault();
            saveChanges();
          }
        });
        row.querySelector("[data-cancel-t]").addEventListener("click", () => {
          editingTeacherId = null;
          renderManageLists();
        });
      } else {
        row.innerHTML = `
          <div><strong>${escapeHtml(t.name)}</strong> — PIN: <code>${escapeHtml(t.pin)}</code></div>
          <div class="manage-row-actions">
            <button type="button" class="btn-row-act" data-rename-t="${escapeHtml(t.id)}">Đổi tên / PIN</button>
            <button type="button" class="btn-row-act danger" data-delete-t="${escapeHtml(t.id)}">Xóa</button>
          </div>
        `;
        row.querySelector("[data-rename-t]").addEventListener("click", () => {
          editingTeacherId = t.id;
          renderManageLists();
        });
        row.querySelector("[data-delete-t]").addEventListener("click", () => {
          if (db.teachers.length <= 1) {
            alert("Cần giữ lại ít nhất 1 giáo viên trong danh sách.");
            return;
          }
          pendingAddTeachers.delete(t.id);
          pendingDeleteTeacherIds.add(t.id);
          db.teachers.splice(tIdx, 1);
          db.reviews = (db.reviews || []).filter(r => r.teacherId !== t.id);
          if (currentUser && currentUser.id === t.id) {
            const firstT = db.teachers[0];
            currentUser = { id: firstT.id, name: firstT.name, role: "teacher" };
            localStorage.setItem(SESSION_KEY, JSON.stringify(currentUser));
          }
          persistConfigNow(`Đang xóa ${t.name} khỏi danh sách Cloud...`);
          renderManageLists();
          renderAll();
        });
      }
      tBox.appendChild(row);
    });

    const lBox = document.getElementById("manageLessonList");
    lBox.innerHTML = "";
    db.lessons.forEach((l, lIdx) => {
      const row = document.createElement("div");
      row.className = "manage-item-row";

      if (editingLessonId === l.id) {
        row.innerHTML = `
          <div class="inline-edit-group">
            <input type="text" class="inline-edit-input mono-input" data-edit-l-code value="${escapeHtml(l.code)}" placeholder="Mã bài" style="max-width:95px;">
            <input type="text" class="inline-edit-input" data-edit-l-title value="${escapeHtml(l.title)}" placeholder="Tên bài giảng">
            <button type="button" class="btn-row-act save" data-save-l>Lưu</button>
            <button type="button" class="btn-row-act" data-cancel-l>Hủy</button>
          </div>
        `;
        const codeInp = row.querySelector("[data-edit-l-code]");
        const titleInp = row.querySelector("[data-edit-l-title]");
        const saveLesson = () => {
          const newCode = codeInp.value.trim();
          const newTitle = titleInp.value.trim();
          if (!newCode || !newTitle) return;
          l.code = newCode;
          l.title = newTitle;
          editingLessonId = null;
          persistConfigNow();
          renderManageLists();
          renderAll();
        };
        row.querySelector("[data-save-l]").addEventListener("click", saveLesson);
        row.querySelector("[data-cancel-l]").addEventListener("click", () => {
          editingLessonId = null;
          renderManageLists();
        });
      } else {
        row.innerHTML = `
          <div><strong>${escapeHtml(l.code)}</strong> — ${escapeHtml(l.title)}</div>
          <div class="manage-row-actions">
            <button type="button" class="btn-row-act" data-rename-l="${escapeHtml(l.id)}">Sửa</button>
            <button type="button" class="btn-row-act danger" data-delete-l="${escapeHtml(l.id)}">Xóa</button>
          </div>
        `;
        row.querySelector("[data-rename-l]").addEventListener("click", () => {
          editingLessonId = l.id;
          renderManageLists();
        });
        row.querySelector("[data-delete-l]").addEventListener("click", () => {
          if (db.lessons.length <= 1) {
            alert("Cần giữ lại ít nhất 1 bài giảng trong danh sách.");
            return;
          }
          db.lessons.splice(lIdx, 1);
          if (currentLessonId === l.id) {
            currentLessonId = db.lessons[0].id;
          }
          persistConfigNow();
          renderManageLists();
          renderAll();
        });
      }
      lBox.appendChild(row);
    });
  }

  function pickNextUnusedPin() {
    const used = new Set((db.teachers || []).map(t => String(t.pin || "").trim()));
    used.add("8888");
    const candidates = ["7777", "9999", "1234", "2468", "3579", "4567", "5678", "6789"];
    for (const c of candidates) {
      if (!used.has(c)) return c;
    }
    return String(Math.floor(1000 + Math.random() * 8999));
  }

  async function handleAddTeacherSubmit() {
    const nameInp = document.getElementById("newTeacherName");
    const pinInp = document.getElementById("newTeacherPin");
    const name = nameInp ? nameInp.value.trim() : "";
    const pin = (pinInp ? pinInp.value.trim() : "") || pickNextUnusedPin();
    if (!name) {
      showManageSaveStatus("Vui lòng nhập tên Giáo viên.", "err");
      if (nameInp) nameInp.focus();
      return;
    }
    const duplicate = (db.teachers || []).find(t => (t.name || "").trim().toLowerCase() === name.toLowerCase());
    if (duplicate) {
      showManageSaveStatus(`Cô ${duplicate.name} đã có trong danh sách (PIN: ${duplicate.pin}). Bấm "Đổi tên / PIN" nếu muốn sửa.`, "err");
      return;
    }
    const id = "gv-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 5);
    const newTeacher = { id, name, pin, role: "teacher" };
    pendingDeleteTeacherIds.delete(id);
    pendingAddTeachers.set(id, newTeacher);
    db.teachers.push(newTeacher);
    if (nameInp) nameInp.value = "";
    if (pinInp) pinInp.value = "";
    renderManageLists();
    renderAdminDashboard();
    populateAuthTeacherSelect();
    await persistConfigNow(`Đang lưu Cô ${name} (PIN: ${pin}) lên Cloud...`);
    logUserActivity("add_teacher", "Thêm tài khoản giáo viên", `${name} (PIN: ${pin})`);
  }

  const btnAddTeacher = document.getElementById("btnAddTeacher");
  if (btnAddTeacher) {
    btnAddTeacher.addEventListener("click", handleAddTeacherSubmit);
  }
  const newTeacherNameInp = document.getElementById("newTeacherName");
  const newTeacherPinInp = document.getElementById("newTeacherPin");
  [newTeacherNameInp, newTeacherPinInp].forEach(inp => {
    if (inp) {
      inp.addEventListener("keydown", e => {
        if (e.key === "Enter") {
          e.preventDefault();
          handleAddTeacherSubmit();
        }
      });
    }
  });

  const btnAddLesson = document.getElementById("btnAddLesson");
  if (btnAddLesson) {
    btnAddLesson.addEventListener("click", () => {
      const codeInp = document.getElementById("newLessonCode");
      const titleInp = document.getElementById("newLessonTitle");
      const urlInp = document.getElementById("newLessonUrl");
      const code = codeInp ? codeInp.value.trim() : "";
      const title = titleInp ? titleInp.value.trim() : "";
      if (!code || !title) return;
      const slug = "ai-" + code.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      const editorUrl = (urlInp ? urlInp.value.trim() : "") || `https://hd-tuongtac-editor.pages.dev/#/slides-editor/edit/${slug}`;
      db.lessons.push({
        id: slug,
        code,
        grade: "Khối mới",
        round: activeRound,
        title,
        editorUrl,
        totalSlides: 18,
        slides: []
      });
      if (codeInp) codeInp.value = "";
      if (titleInp) titleInp.value = "";
      if (urlInp) urlInp.value = "";
      persistConfigNow(`Đang lưu bài ${code} lên Cloud...`);
      renderManageLists();
      renderAll();
    });
  }

  // =========================================================================
  // BUG REPORTS & TEACHER FEEDBACK SYSTEM (GIỐNG CẨM NANG TƯ VẤN)
  // =========================================================================
  let bugStatusFilter = "ALL";
  let pendingBugImageDataUrl = "";
  let pendingBugContextMeta = {};
  let activeBugModalTab = "form";

  function updateBugModalTabCounters() {
    const allBugs = Array.isArray(db.bugReports) ? db.bugReports : [];
    const openCount = allBugs.filter(b => b && b.status !== "resolved").length;
    const lbl = document.getElementById("lblBugModalListCount");
    if (lbl) {
      lbl.textContent = openCount > 0 ? `${openCount} chờ xử lý / ${allBugs.length}` : String(allBugs.length);
    }
  }

  function switchBugModalTab(tabName) {
    activeBugModalTab = tabName === "list" ? "list" : "form";
    const btnList = document.getElementById("btnBugModalTabList");
    const btnForm = document.getElementById("btnBugModalTabForm");
    const listView = document.getElementById("bugModalListView");
    const formView = document.getElementById("formBugReport");

    if (btnList) btnList.classList.toggle("active", activeBugModalTab === "list");
    if (btnForm) btnForm.classList.toggle("active", activeBugModalTab === "form");
    if (listView) listView.classList.toggle("hidden", activeBugModalTab !== "list");
    if (formView) formView.classList.toggle("hidden", activeBugModalTab !== "form");

    updateBugModalTabCounters();
    if (activeBugModalTab === "list") {
      renderBugReportsPanelInto("bugModalListView");
    } else {
      const descInp = document.getElementById("bugDescriptionInput");
      if (descInp) descInp.focus();
    }
  }

  function compressBugImageBlobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = e => {
        const img = new Image();
        img.onload = () => {
          const maxDim = 1100;
          let w = img.width;
          let h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w > h) {
              h = Math.round((h * maxDim) / w);
              w = maxDim;
            } else {
              w = Math.round((w * maxDim) / h);
              h = maxDim;
            }
          }
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL("image/jpeg", 0.78));
        };
        img.onerror = reject;
        img.src = e.target.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  function setBugPreviewImage(dataUrl) {
    pendingBugImageDataUrl = dataUrl || "";
    const wrap = document.getElementById("bugImagePreviewWrap");
    const img = document.getElementById("bugImagePreview");
    const promptEl = document.getElementById("bugPastePromptText");
    if (!wrap || !img || !promptEl) return;
    if (pendingBugImageDataUrl) {
      img.src = pendingBugImageDataUrl;
      wrap.classList.remove("hidden");
      promptEl.classList.add("hidden");
    } else {
      img.src = "";
      wrap.classList.add("hidden");
      promptEl.classList.remove("hidden");
    }
  }

  function showBugSubmitStatus(text, state = "saving") {
    const st = document.getElementById("bugSubmitStatus");
    if (!st) return;
    if (!text) {
      st.className = "manage-save-status hidden";
      st.textContent = "";
      return;
    }
    st.textContent = text;
    st.className = `manage-save-status ${state}`;
  }

  function renderBugReportsPanelInto(containerId) {
    const container = document.getElementById(containerId);
    if (!container) return;

    const allBugs = Array.isArray(db.bugReports) ? db.bugReports : [];
    const openCount = allBugs.filter(b => b && b.status !== "resolved").length;
    updateBugModalTabCounters();

    const filtered = allBugs.filter(b => {
      if (bugStatusFilter === "OPEN") return b.status !== "resolved";
      if (bugStatusFilter === "RESOLVED") return b.status === "resolved";
      return true;
    });

    const isAdmin = Boolean(hasAdminPrivilege(currentUser));

    const cardsHtml = filtered.length === 0
      ? `<div style="padding:28px;text-align:center;color:#64748B;">Chưa có báo lỗi hoặc phản hồi nào trong mục này.</div>`
      : filtered.map(b => {
          const isResolved = b.status === "resolved";
          const createdStr = b.createdAt ? new Date(b.createdAt).toLocaleString("vi-VN") : "";
          const roleLabel = b.reporterRole === "admin" ? "Ban Quản lý" : "Giáo viên";
          const canReply = isAdmin || (currentUser && currentUser.id === b.reporterId);
          return `
            <div class="bug-item-card ${isResolved ? "resolved" : "open"}">
              <div class="bug-item-head">
                <div class="bug-item-meta">
                  <span class="bug-status-badge ${isResolved ? "done" : "open"}">
                    ${isResolved ? "Đã xử lý" : "Chờ xử lý"}
                  </span>
                  <strong>${escapeHtml(b.targetContext || "Báo lỗi chung")}</strong>
                  <span class="bug-cat-badge">${escapeHtml(b.category || "Báo lỗi")}</span>
                </div>
                <span class="bug-reporter-time">
                  Người gửi: <strong>${escapeHtml(b.reporterName || "")}</strong> (${roleLabel}) · ${escapeHtml(createdStr)}
                </span>
              </div>

              <div class="bug-desc-box">${escapeHtml(b.description || "")}</div>

              ${b.screenshotDataUrl ? `
                <div>
                  <img src="${escapeHtml(b.screenshotDataUrl)}" alt="Ảnh chụp màn hình báo lỗi" class="bug-thumb-img" data-zoom-bug-img="${escapeHtml(b.id)}" title="Bấm vào ảnh để phóng to">
                </div>
              ` : ""}

              ${isResolved && b.resolvedBy ? `
                <div class="bug-resolved-banner">
                  Đã được xử lý bởi <strong>${escapeHtml(b.resolvedBy)}</strong> lúc ${b.resolvedAt ? escapeHtml(new Date(b.resolvedAt).toLocaleString("vi-VN")) : ""}
                </div>
              ` : ""}

              ${Array.isArray(b.replies) && b.replies.length > 0 ? `
                <div class="bug-replies-box">
                  <div style="font-size:11.5px;font-weight:700;color:#475569;">Trao đổi / Phản hồi (${b.replies.length}):</div>
                  ${b.replies.map(rp => {
                    const rpTime = rp.createdAt ? new Date(rp.createdAt).toLocaleString("vi-VN") : "";
                    const rpRole = rp.authorRole === "admin" ? "Ban Quản lý" : "Giáo viên";
                    return `
                      <div class="bug-reply-item">
                        <div style="font-size:11.5px;color:#64748B;margin-bottom:2px;">
                          <strong style="color:#DB2777;">${escapeHtml(rp.authorName || "")}</strong> (${rpRole}) · ${escapeHtml(rpTime)}
                        </div>
                        <div style="white-space:pre-line;">${escapeHtml(rp.text || "")}</div>
                      </div>
                    `;
                  }).join("")}
                </div>
              ` : ""}

              ${canReply ? `
                <div class="bug-reply-row">
                  <input type="text" class="input-control" data-bug-reply-input="${escapeHtml(b.id)}" placeholder="${isAdmin ? "Nhập phản hồi cho Giáo viên tại đây..." : "Bổ sung thông tin hoặc phản hồi cho Quản lý..."}" style="flex:1;padding:7px 10px;font-size:13px;">
                  <button type="button" class="btn-row-act save" data-bug-reply-send="${escapeHtml(b.id)}">Gửi phản hồi</button>
                </div>
              ` : ""}

              ${isAdmin ? `
                <div class="bug-actions-row">
                  ${b.lessonId ? `
                    <button type="button" class="btn-row-act" data-bug-goto-lesson="${escapeHtml(b.id)}">
                      Mở bài giảng này
                    </button>
                  ` : ""}
                  <button type="button" class="btn-row-act ${isResolved ? "" : "save"}" data-bug-toggle-resolve="${escapeHtml(b.id)}">
                    ${isResolved ? "Mở lại báo lỗi" : "Đánh dấu Đã xử lý"}
                  </button>
                  <button type="button" class="btn-row-act danger" data-bug-delete="${escapeHtml(b.id)}">
                    Xóa
                  </button>
                </div>
              ` : ""}
            </div>
          `;
        }).join("");

    const isInsideModal = containerId === "bugModalListView";
    container.innerHTML = `
      <div class="admin-card" style="${isInsideModal ? "border:none;padding:2px;box-shadow:none;" : ""}">
        <div class="admin-card-head" style="${isInsideModal ? "padding-bottom:10px;margin-bottom:10px;" : "margin-bottom:12px;flex-wrap:wrap;gap:10px;"}">
          <div>
            <h2 class="admin-title" style="${isInsideModal ? "font-size:15.5px;margin:0;" : "margin:0;"}">
              Danh sách Báo lỗi &amp; Phản hồi (${openCount} chờ xử lý / Tổng ${allBugs.length})
            </h2>
            <p style="margin:3px 0 0 0;font-size:12.5px;color:var(--ink-muted);">
              Giáo viên có thể báo lỗi trực tiếp kèm ảnh chụp màn hình để Quản lý xử lý ngay.
            </p>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <div class="bug-filter-pills">
              <button type="button" class="bug-filter-pill ${bugStatusFilter === "ALL" ? "active" : ""}" data-bug-filter="ALL">Tất cả (${allBugs.length})</button>
              <button type="button" class="bug-filter-pill ${bugStatusFilter === "OPEN" ? "active" : ""}" data-bug-filter="OPEN">Chờ xử lý (${openCount})</button>
              <button type="button" class="bug-filter-pill ${bugStatusFilter === "RESOLVED" ? "active" : ""}" data-bug-filter="RESOLVED">Đã xử lý (${allBugs.length - openCount})</button>
            </div>
            <button type="button" class="btn-primary" id="btnNewBugFromList_${escapeHtml(containerId)}">+ Gửi báo lỗi mới</button>
          </div>
        </div>
        <div class="bug-card-list">${cardsHtml}</div>
      </div>
    `;

    const btnNew = container.querySelector(`#btnNewBugFromList_${containerId}`);
    if (btnNew) {
      btnNew.onclick = () => {
        if (isInsideModal) {
          switchBugModalTab("form");
        } else {
          openBugReportModal({ initialTab: "form" });
        }
      };
    }

    container.querySelectorAll("[data-bug-filter]").forEach(btn => {
      btn.onclick = () => {
        bugStatusFilter = btn.dataset.bugFilter;
        renderBugReportsPanelInto(containerId);
      };
    });

    container.querySelectorAll("[data-zoom-bug-img]").forEach(img => {
      img.onclick = () => {
        const bug = (db.bugReports || []).find(item => item.id === img.dataset.zoomBugImg);
        if (!bug || !bug.screenshotDataUrl) return;
        openImageLightbox(bug.screenshotDataUrl, bug.targetContext || "Ảnh chụp màn hình Báo lỗi");
      };
    });

    container.querySelectorAll("[data-bug-goto-lesson]").forEach(btn => {
      btn.onclick = () => {
        if (!isAdmin) return;
        const bug = (db.bugReports || []).find(item => item.id === btn.dataset.bugGotoLesson);
        if (!bug || !bug.lessonId) return;
        const dlg = document.getElementById("bugReportDialog");
        if (dlg && dlg.open) dlg.close();
        const targetLesson = (db.lessons || []).find(l => l.id === bug.lessonId);
        if (targetLesson) {
          const r = getLessonRound(targetLesson);
          if (r !== activeRound) switchActiveRound(r);
          currentLessonId = targetLesson.id;
          adminSelectedLessonId = targetLesson.id;
          activeAdminTab = "comparison";
          renderAll();
        }
      };
    });

    container.querySelectorAll("[data-bug-toggle-resolve]").forEach(btn => {
      btn.onclick = async () => {
        const bug = (db.bugReports || []).find(item => item.id === btn.dataset.bugToggleResolve);
        if (!bug) return;
        if (bug.status === "resolved") {
          bug.status = "open";
          bug.resolvedBy = "";
          bug.resolvedAt = null;
        } else {
          bug.status = "resolved";
          bug.resolvedBy = currentUser ? currentUser.name : "Ban Quản lý";
          bug.resolvedAt = new Date().toISOString();
        }
        bug.updatedAt = new Date().toISOString();
        localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
        renderTopBar();
        renderBugReportsPanelInto(containerId);
        if (containerId !== "bugModalListView") renderBugReportsPanelInto("bugModalListView");
        if (isAdminView) renderAdminDashboard();
        await saveBugRowToCloud(bug);
        logUserActivity(
          "resolve_bug",
          bug.status === "resolved" ? "Đánh dấu đã xử lý báo lỗi" : "Mở lại báo lỗi",
          bug.targetContext || "",
          bug.lessonCode || ""
        );
      };
    });

    container.querySelectorAll("[data-bug-reply-send]").forEach(btn => {
      const submitReply = async () => {
        const bugId = btn.dataset.bugReplySend;
        const bug = (db.bugReports || []).find(item => item.id === bugId);
        const inp = container.querySelector(`[data-bug-reply-input="${bugId}"]`);
        const text = inp ? inp.value.trim() : "";
        if (!bug || !text) return;
        if (!Array.isArray(bug.replies)) bug.replies = [];
        bug.replies.push({
          id: "rep-" + Date.now().toString(36),
          authorId: currentUser ? currentUser.id : "admin",
          authorName: currentUser ? currentUser.name : "Ban Quản lý",
          authorRole: currentUser ? currentUser.role : "admin",
          text,
          createdAt: new Date().toISOString()
        });
        bug.updatedAt = new Date().toISOString();
        localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
        renderBugReportsPanelInto(containerId);
        if (containerId !== "bugModalListView") renderBugReportsPanelInto("bugModalListView");
        await saveBugRowToCloud(bug);
        logUserActivity("reply_bug", "Phản hồi trao đổi báo lỗi", `${bug.targetContext || ""}: ${text.slice(0, 80)}`, bug.lessonCode || "");
      };
      btn.onclick = submitReply;
      const inpEl = container.querySelector(`[data-bug-reply-input="${btn.dataset.bugReplySend}"]`);
      if (inpEl) {
        inpEl.onkeydown = e => {
          if (e.key === "Enter") {
            e.preventDefault();
            submitReply();
          }
        };
      }
    });

    container.querySelectorAll("[data-bug-delete]").forEach(btn => {
      btn.onclick = async () => {
        const bug = (db.bugReports || []).find(item => item.id === btn.dataset.bugDelete);
        if (!bug) return;
        if (!confirm("Xóa báo lỗi này?")) return;
        db.bugReports = (db.bugReports || []).filter(item => item.id !== bug.id);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
        renderTopBar();
        renderBugReportsPanelInto(containerId);
        if (containerId !== "bugModalListView") renderBugReportsPanelInto("bugModalListView");
        if (isAdminView) renderAdminDashboard();
        await deleteBugRowFromCloud(bug.id);
      };
    });
  }

  function openBugReportModal(prefill = {}) {
    const lesson = getCurrentLesson();
    const slidePart = (!isAdminView && activeSlideNumber && activeSlideNumber !== "chung")
      ? ` — Slide ${activeSlideNumber}`
      : "";
    const defaultTarget = prefill.targetContext || (lesson ? `${lesson.code}${slidePart} (${lesson.title})` : "Hệ thống Nhận xét Bài giảng");
    pendingBugContextMeta = {
      lessonId: prefill.lessonId !== undefined ? prefill.lessonId : (lesson ? lesson.id : ""),
      lessonCode: prefill.lessonCode !== undefined ? prefill.lessonCode : (lesson ? lesson.code : ""),
      lessonTitle: prefill.lessonTitle !== undefined ? prefill.lessonTitle : (lesson ? lesson.title : "")
    };

    const targetInp = document.getElementById("bugTargetContext");
    const catSel = document.getElementById("bugCategorySelect");
    const descInp = document.getElementById("bugDescriptionInput");
    if (targetInp) targetInp.value = defaultTarget;
    if (catSel && prefill.category) catSel.value = prefill.category;
    if (descInp) descInp.value = "";
    setBugPreviewImage("");
    showBugSubmitStatus("");

    const initialTab = prefill.initialTab || "form";
    switchBugModalTab(initialTab);

    const dlg = document.getElementById("bugReportDialog");
    if (dlg) {
      if (!dlg.open) dlg.showModal();
      if (initialTab === "form" && descInp) descInp.focus();
    }

    fetchCloudDb(false).then(() => {
      renderTopBar();
      updateBugModalTabCounters();
      if (activeBugModalTab === "list") {
        renderBugReportsPanelInto("bugModalListView");
      }
    }).catch(() => {});
  }

  function setupBugReportDialog() {
    const btnTabList = document.getElementById("btnBugModalTabList");
    const btnTabForm = document.getElementById("btnBugModalTabForm");
    if (btnTabList) btnTabList.addEventListener("click", () => switchBugModalTab("list"));
    if (btnTabForm) btnTabForm.addEventListener("click", () => switchBugModalTab("form"));

    const btnTopBug = document.getElementById("btnTopOpenBugReport");
    if (btnTopBug) {
      btnTopBug.addEventListener("click", () => {
        const hasOpenBugs = (db.bugReports || []).some(b => b && b.status !== "resolved");
        const isAdmin = hasAdminPrivilege(currentUser);
        openBugReportModal({
          initialTab: (isAdmin && hasOpenBugs) ? "list" : "form"
        });
      });
    }

    const fileInp = document.getElementById("bugImageFileInput");
    if (fileInp) {
      fileInp.addEventListener("change", async e => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        try {
          const dataUrl = await compressBugImageBlobToDataUrl(file);
          setBugPreviewImage(dataUrl);
        } catch (err) {}
        fileInp.value = "";
      });
    }

    const pasteZone = document.getElementById("bugPasteZone");
    const bugDlgEl = document.getElementById("bugReportDialog");
    async function handleDroppedImageEvent(e) {
      e.preventDefault();
      e.stopPropagation();
      if (pasteZone) pasteZone.classList.remove("drag-over");
      const dt = e.dataTransfer;
      if (!dt) return;
      let imgFile = null;
      if (dt.files && dt.files.length > 0) {
        imgFile = Array.from(dt.files).find(f => !f.type || f.type.startsWith("image/")) || dt.files[0];
      } else if (dt.items && dt.items.length > 0) {
        const item = Array.from(dt.items).find(it => it.kind === "file");
        if (item) imgFile = item.getAsFile();
      }
      if (!imgFile) return;
      try {
        if (activeBugModalTab !== "form") switchBugModalTab("form");
        const dataUrl = await compressBugImageBlobToDataUrl(imgFile);
        setBugPreviewImage(dataUrl);
      } catch (err) {}
    }

    [pasteZone, bugDlgEl].forEach(targetEl => {
      if (!targetEl) return;
      ["dragenter", "dragover"].forEach(evName => {
        targetEl.addEventListener(evName, e => {
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
          if (pasteZone) pasteZone.classList.add("drag-over");
        });
      });
      ["dragleave", "dragend"].forEach(evName => {
        targetEl.addEventListener(evName, e => {
          e.preventDefault();
          e.stopPropagation();
          if (targetEl === pasteZone && pasteZone) pasteZone.classList.remove("drag-over");
        });
      });
      targetEl.addEventListener("drop", handleDroppedImageEvent);
    });

    const btnRemoveImg = document.getElementById("btnRemoveBugImage");
    if (btnRemoveImg) {
      btnRemoveImg.addEventListener("click", e => {
        e.stopPropagation();
        setBugPreviewImage("");
      });
    }

    document.addEventListener("paste", async e => {
      const dlg = document.getElementById("bugReportDialog");
      if (!dlg || !dlg.open) return;
      const items = (e.clipboardData && e.clipboardData.items) ? Array.from(e.clipboardData.items) : [];
      const imgItem = items.find(it => it.type && it.type.startsWith("image/"));
      if (!imgItem) return;
      e.preventDefault();
      const blob = imgItem.getAsFile();
      if (!blob) return;
      try {
        if (activeBugModalTab !== "form") switchBugModalTab("form");
        const dataUrl = await compressBugImageBlobToDataUrl(blob);
        setBugPreviewImage(dataUrl);
      } catch (err) {}
    });

    const form = document.getElementById("formBugReport");
    if (form) {
      form.addEventListener("submit", async e => {
        e.preventDefault();
        const targetContext = document.getElementById("bugTargetContext").value.trim() || "Báo lỗi chung";
        const category = document.getElementById("bugCategorySelect").value;
        const description = document.getElementById("bugDescriptionInput").value.trim();
        if (!description) return;

        const submitBtn = document.getElementById("btnSubmitBugReport");
        const origSubmitText = submitBtn ? submitBtn.textContent : "";
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = "Đang gửi báo lỗi...";
        }
        showBugSubmitStatus("Đang gửi báo lỗi trực tiếp cho Quản lý...", "saving");

        if (!Array.isArray(db.bugReports)) db.bugReports = [];
        const newBug = {
          id: "bug-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
          reporterId: currentUser ? currentUser.id : "guest",
          reporterName: currentUser ? currentUser.name : "Giáo viên",
          reporterRole: currentUser ? currentUser.role : "teacher",
          targetContext,
          category,
          description,
          screenshotDataUrl: pendingBugImageDataUrl || "",
          lessonId: pendingBugContextMeta.lessonId || "",
          lessonCode: pendingBugContextMeta.lessonCode || "",
          lessonTitle: pendingBugContextMeta.lessonTitle || "",
          status: "open",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          resolvedBy: "",
          resolvedAt: null
        };

        db.bugReports.unshift(newBug);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(db));

        const savedCloud = await saveBugRowToCloud(newBug);
        logUserActivity("report_bug", "Gửi báo lỗi / phản hồi", `${targetContext}: ${description.slice(0, 90)}`, newBug.lessonCode || "");
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = origSubmitText;
        }

        document.getElementById("bugDescriptionInput").value = "";
        setBugPreviewImage("");
        showBugSubmitStatus(savedCloud ? "Đã gửi báo lỗi thành công!" : "Đã lưu tạm trên máy, hệ thống sẽ tự đồng bộ lại.", savedCloud ? "ok" : "err");
        switchBugModalTab("list");
        renderTopBar();
        if (isAdminView) renderAdminDashboard();
      });
    }
  }

  function renderAll() {
    const authPortal = document.getElementById("authPortal");
    const mainTopBar = document.getElementById("mainTopBar");
    const appShell = document.getElementById("appShell");
    const teacherWorkspace = document.getElementById("teacherWorkspace");
    const adminWorkspace = document.getElementById("adminWorkspace");
    const btvWorkspace = document.getElementById("btvWorkspace");
    const lessonSidebar = document.getElementById("lessonSidebar");

    if (!currentUser) {
      if (authPortal) authPortal.classList.remove("hidden");
      if (mainTopBar) mainTopBar.classList.add("hidden");
      if (appShell) appShell.classList.add("hidden");
      if (teacherWorkspace) teacherWorkspace.classList.add("hidden");
      if (adminWorkspace) adminWorkspace.classList.add("hidden");
      if (btvWorkspace) btvWorkspace.classList.add("hidden");
      populateAuthTeacherSelect();
      return;
    }

    if (authPortal) authPortal.classList.add("hidden");
    if (mainTopBar) mainTopBar.classList.remove("hidden");
    if (appShell) appShell.classList.remove("hidden");

    const isBtvScreen = Boolean(currentUser.role === "btv" || (hasAdminPrivilege(currentUser) && isAdminPreviewingBtv));
    if (isBtvScreen) {
      isAdminView = false;
    }

    renderLessonSidebar();
    renderTopBar();
    updateSidebarUI();

    // STRICT ROLE ISOLATION FOR BTV (OR ADMIN PREVIEWING BTV VIEW)
    if (isBtvScreen) {
      if (teacherWorkspace) teacherWorkspace.classList.add("hidden");
      if (adminWorkspace) adminWorkspace.classList.add("hidden");
      if (lessonSidebar) lessonSidebar.classList.add("hidden");
      if (btvWorkspace) btvWorkspace.classList.remove("hidden");
      renderBtvSpreadsheet();
      if (currentUser.role === "btv") {
        ensureBtvViewerIdentifiedAndStartHeartbeat();
      } else {
        ensureUserHeartbeatStarted();
      }
      return;
    } else {
      if (btvWorkspace) btvWorkspace.classList.add("hidden");
      if (lessonSidebar) lessonSidebar.classList.remove("hidden");
    }

    ensureUserHeartbeatStarted();

    if (hasAdminPrivilege(currentUser) && isAdminView) {
      if (lessonSidebar) lessonSidebar.classList.add("hidden");
      if (teacherWorkspace) teacherWorkspace.classList.add("hidden");
      if (adminWorkspace) adminWorkspace.classList.remove("hidden");
      renderAdminDashboard();
    } else {
      // Teacher Form (both regular teachers and Phạm Mỹ Linh / Admin switching to "Xem phiếu GV")
      isAdminView = false;
      activeRound = 2;
      const v2Lessons = getLessonsForRound(2);
      if (v2Lessons.length > 0 && !v2Lessons.some(l => l.id === currentLessonId)) {
        currentLessonId = v2Lessons[0].id;
      }
      if (lessonSidebar) lessonSidebar.classList.remove("hidden");
      if (teacherWorkspace) teacherWorkspace.classList.remove("hidden");
      if (adminWorkspace) adminWorkspace.classList.add("hidden");
      renderQuickSlideStrip();
      renderCriteriaForm();
    }
  }

  // Global Drag & Drop Prevention (Ngăn trình duyệt tự ý mở file ảnh khi kéo thả nhầm ra ngoài vùng nhận diện)
  window.addEventListener("dragover", e => {
    e.preventDefault();
  }, false);
  window.addEventListener("drop", e => {
    e.preventDefault();
  }, false);

  const linkOpenHdTab = document.getElementById("linkOpenHdTab");
  if (linkOpenHdTab) {
    linkOpenHdTab.addEventListener("click", () => {
      if (currentUser && currentUser.role !== "btv" && !isAdminView && !isAdminPreviewingBtv) {
        const l = getCurrentLesson();
        if (l) logUserActivity("open_hd_slide", "Mở xem Slide HD Tương tác", `${l.code} — ${l.title}`, l.code, { asTeacherActor: true });
      }
    });
  }

  async function buildBtvWorkbookBuffer(targetPeriodLabel) {
    const ExcelLib = window.ExcelJS;
    if (!ExcelLib || !ExcelLib.Workbook) {
      throw new Error("ExcelJS chưa sẵn sàng");
    }

    const allReports = db.synthesis_reports || [];
    const matchingSheets = allReports
      .filter(s => extractSheetPeriodLabel(s) === targetPeriodLabel)
      .sort((a, b) => extractOrderKey(a) - extractOrderKey(b));
    const sheetsToExport = matchingSheets.length > 0
      ? matchingSheets
      : [allReports[activeBtvSheetIdx] || allReports[0]].filter(Boolean);

    const readImageMeta = (bytes, ext) => {
      try {
        if (ext === "png" && bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
          const w = (bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19];
          const h = (bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23];
          if (w > 0 && h > 0) return { width: w, height: h };
        }
        if (ext === "jpeg" && bytes.length > 4 && bytes[0] === 0xFF && bytes[1] === 0xD8) {
          let i = 2;
          while (i + 9 < bytes.length) {
            if (bytes[i] !== 0xFF) { i++; continue; }
            const marker = bytes[i + 1];
            const segLen = (bytes[i + 2] << 8) | bytes[i + 3];
            if ((marker >= 0xC0 && marker <= 0xC3) && i + 8 < bytes.length) {
              const h = (bytes[i + 5] << 8) | bytes[i + 6];
              const w = (bytes[i + 7] << 8) | bytes[i + 8];
              if (w > 0 && h > 0) return { width: w, height: h };
              break;
            }
            if (segLen < 2) break;
            i += 2 + segLen;
          }
        }
      } catch (e) {}
      return { width: 1280, height: 720 };
    };

    const loadImageAsset = async (rawImg) => {
      const v = String(rawImg || "").trim();
      if (!v) return null;
      const src = /^(data:|https?:|\/|data\/)/i.test(v) ? v : `data/slide_imgs/${v}`;
      try {
        let bytes;
        let ext = "png";
        if (src.startsWith("data:")) {
          const commaIdx = src.indexOf(",");
          if (commaIdx < 0) return null;
          const header = src.slice(0, commaIdx).toLowerCase();
          ext = (header.includes("jpeg") || header.includes("jpg")) ? "jpeg" : "png";
          const bin = atob(src.slice(commaIdx + 1));
          bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        } else {
          const resp = await fetch(src, { cache: "no-store" });
          if (!resp.ok) return null;
          const ab = await resp.arrayBuffer();
          bytes = new Uint8Array(ab);
          if (/\.jpe?g(?:$|\?)/i.test(src) || (bytes[0] === 0xFF && bytes[1] === 0xD8)) {
            ext = "jpeg";
          }
        }
        if (!bytes || bytes.length === 0) return null;
        const dims = readImageMeta(bytes, ext);
        return { buffer: bytes, extension: ext, dims };
      } catch (e) {
        return null;
      }
    };

    const critStyles = {
      "1": { bg: "FFDCFCE7", fg: "FF065F46" },
      "2": { bg: "FFFEF3C7", fg: "FF92400E" },
      "3": { bg: "FFDBEAFE", fg: "FF1E40AF" },
      "4": { bg: "FFFFE4E6", fg: "FF9F1239" }
    };

    const thinBorder = {
      top: { style: "thin", color: { argb: "FFCBD5E1" } },
      left: { style: "thin", color: { argb: "FFCBD5E1" } },
      bottom: { style: "thin", color: { argb: "FFCBD5E1" } },
      right: { style: "thin", color: { argb: "FFCBD5E1" } }
    };

    const wb = new ExcelLib.Workbook();
    wb.creator = "NovaStars Education";
    wb.created = new Date();

    const usedTabNames = new Set();
    for (let sIdx = 0; sIdx < sheetsToExport.length; sIdx++) {
      const sheet = sheetsToExport[sIdx];
      const cleanCode = cleanDisplayLessonCode(sheet.lessonCode || sheet.lesson_code || "");
      let tabName = (cleanCode ? `Bài ${cleanCode}` : (sheet.sheet_name || `Bài ${sIdx + 1}`))
        .replace(/[\\/?*\[\]:]/g, "-")
        .slice(0, 31);
      while (usedTabNames.has(tabName)) {
        tabName = `${tabName.slice(0, 27)}_${sIdx + 1}`;
      }
      usedTabNames.add(tabName);

      const ws = wb.addWorksheet(tabName);
      ws.columns = [
        { key: "stt", width: 8 },
        { key: "tieu_chi", width: 26 },
        { key: "nhan_xet", width: 58 },
        { key: "dan_chung", width: 34 },
        { key: "anh", width: 38 }
      ];

      // Row 1: Title
      const r1 = ws.addRow([sheet.title || tabName]);
      ws.mergeCells("A1:E1");
      r1.height = 30;
      r1.getCell(1).font = { name: "Arial", size: 13, bold: true, color: { argb: "FFFFFFFF" } };
      r1.getCell(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
      r1.getCell(1).alignment = { vertical: "middle", horizontal: "left", indent: 1 };

      // Row 2: Subtitle
      const r2 = ws.addRow([sheet.subtitle || `Đợt ${targetPeriodLabel}`]);
      ws.mergeCells("A2:E2");
      r2.height = 22;
      r2.getCell(1).font = { name: "Arial", size: 10, color: { argb: "FF475569" } };
      r2.getCell(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
      r2.getCell(1).alignment = { vertical: "middle", horizontal: "left", indent: 1 };

      // Row 3: Spacer
      const r3 = ws.addRow([]);
      r3.height = 8;

      // Row 4: Table Headers
      const r4 = ws.addRow(["STT", "Tiêu chí đánh giá", "Nội dung nhận xét", "Dẫn chứng slide", "Ảnh slide dẫn chứng"]);
      r4.height = 28;
      for (let c = 1; c <= 5; c++) {
        const cell = r4.getCell(c);
        cell.font = { name: "Arial", size: 11, bold: true, color: { argb: "FF0F172A" } };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } };
        cell.alignment = { vertical: "middle", horizontal: c === 1 || c === 5 ? "center" : "left", wrapText: true };
        cell.border = thinBorder;
      }

      const rowsList = Array.isArray(sheet.rows) ? sheet.rows : [];
      for (const row of rowsList) {
        const rawItems = (Array.isArray(row.items) && row.items.length > 0) ? row.items : null;
        const filteredItems = rawItems
          ? rawItems.filter(it => String((it && it.nhan_xet) || "").trim().length > 0 || String((it && it.img) || "").trim().length > 0)
          : (String(row.nhan_xet || "").trim().length > 0 || String(row.img || "").trim().length > 0
              ? [{ nhan_xet: row.nhan_xet || "", dan_chung: row.dan_chung || "", img: row.img || "", caption: "" }]
              : []);
        if (filteredItems.length === 0) continue;

        const st = critStyles[String(row.stt)] || { bg: "FFF8FAFC", fg: "FF0F172A" };
        const startRowNum = ws.rowCount + 1;

        for (let i = 0; i < filteredItems.length; i++) {
          const item = filteredItems[i];
          const nxText = String(item.nhan_xet || "").trim();
          const dcText = String(item.dan_chung || "").trim() || "—";
          const capText = String(item.caption || "").trim();
          const imgAsset = await loadImageAsset(item.img);

          const excelRow = ws.addRow([
            i === 0 ? String(row.stt || "") : "",
            i === 0 ? String(row.tieu_chi || "") : "",
            nxText,
            dcText,
            imgAsset ? (capText ? `${capText}` : "") : (capText || "—")
          ]);
          const rowNum = excelRow.number;

          for (let c = 1; c <= 5; c++) {
            const cell = excelRow.getCell(c);
            cell.border = thinBorder;
            if (c <= 2) {
              cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: st.bg } };
              cell.font = { name: "Arial", size: 11, bold: true, color: { argb: st.fg } };
              cell.alignment = { vertical: "middle", horizontal: c === 1 ? "center" : "left", wrapText: true };
            } else {
              cell.font = { name: "Arial", size: 10.5, color: { argb: "FF1E293B" } };
              cell.alignment = {
                vertical: imgAsset && c === 5 ? "bottom" : "top",
                horizontal: c === 5 ? "center" : "left",
                wrapText: true
              };
            }
          }

          // Dynamic row height based on wrapped lines & embedded image aspect ratio
          const estLines = Math.max(
            nxText.split("\n").reduce((acc, ln) => acc + Math.max(1, Math.ceil(ln.length / 50)), 0),
            dcText.split("\n").reduce((acc, ln) => acc + Math.max(1, Math.ceil(ln.length / 28)), 0)
          );
          let imgHeightPt = 0;
          if (imgAsset) {
            const targetW = 240;
            const targetH = Math.min(180, Math.max(95, Math.round(targetW * (imgAsset.dims.height / Math.max(1, imgAsset.dims.width)))));
            imgHeightPt = Math.round(targetH * 0.75) + (capText ? 22 : 12);
            const imgId = wb.addImage({
              buffer: imgAsset.buffer,
              extension: imgAsset.extension
            });
            ws.addImage(imgId, {
              tl: { col: 4.1, row: rowNum - 1 + 0.08 },
              ext: { width: targetW, height: targetH },
              editAs: "oneCell"
            });
          }
          excelRow.height = Math.max(36, estLines * 16 + 14, imgHeightPt);
        }

        const endRowNum = ws.rowCount;
        if (endRowNum > startRowNum) {
          ws.mergeCells(startRowNum, 1, endRowNum, 1);
          ws.mergeCells(startRowNum, 2, endRowNum, 2);
        }
      }
    }

    const buffer = await wb.xlsx.writeBuffer();
    const safeSlug = String(targetPeriodLabel || "04_12_2026")
      .replace(/Tháng\s*/i, "Thang_")
      .replace(/[^\p{L}\p{N}]+/gu, "_")
      .replace(/^_+|_+$/g, "");
    return {
      buffer,
      filename: `TONG_HOP_NHAN_XET_BTV_5_BAI_${safeSlug}.xlsx`,
      sheetCount: sheetsToExport.length
    };
  }

  const btnBtvDownloadExcel = document.getElementById("btnBtvDownloadExcel");
  if (btnBtvDownloadExcel) {
    btnBtvDownloadExcel.addEventListener("click", async () => {
      const origLabel = btnBtvDownloadExcel.textContent;
      btnBtvDownloadExcel.disabled = true;
      btnBtvDownloadExcel.textContent = "Đang xuất file Excel...";
      try {
        const curSheet = (db.synthesis_reports || [])[activeBtvSheetIdx] || (db.synthesis_reports || [])[0];
        const targetPeriod = curSheet ? extractSheetPeriodLabel(curSheet) : "04/12/2026";
        const code = curSheet ? cleanDisplayLessonCode(curSheet.lessonCode || curSheet.lesson_code || "") : "";
        const { buffer, filename } = await buildBtvWorkbookBuffer(targetPeriod);
        const blob = new Blob([buffer], {
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);

        if (currentUser && currentUser.role === "btv") {
          updateCurrentBtvSession({ downloadFile: filename });
          logUserActivity("btv_download_excel", "Tải file Excel báo cáo BTV", `${filename} (${targetPeriod})`, code, { keepalive: true });
        }
      } catch (err) {
        alert("Không thể xuất file Excel lúc này. Vui lòng tải lại trang và thử lại.");
      } finally {
        btnBtvDownloadExcel.disabled = false;
        btnBtvDownloadExcel.textContent = origLabel;
      }
    });
  }

  setupSidebar();
  setupRoundSwitchers();
  setupModeControls();
  setupDialogs();
  setupBugReportDialog();
  setupAuthPortal();
  populateAuthTeacherSelect();
  renderAll();
  fetchServerDb();

  // Auto-sync from Cloud when window regains focus or every 10s in Admin view
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      fetchCloudDb(false);
      if (currentUser && currentUser.role === "btv") {
        sendBtvHeartbeat(true);
      } else if (currentUser) {
        sendUserPresenceHeartbeat({ force: true, isOnline: true });
      }
    } else if (currentUser && currentUser.role !== "btv" && !isAdminView && !isAdminPreviewingBtv) {
      // Do NOT mark teacher offline when simply switching tabs (e.g. viewing HD Slide tab); keep green dot until TTL or close
      const l = getCurrentLesson();
      sendUserPresenceHeartbeat({
        customStatus: l ? `Đang mở tab khác / Xem Slide (${l.code})` : "Đang mở tab khác",
        force: true,
        isOnline: true,
        useKeepalive: true
      });
    }
  });
  window.addEventListener("pagehide", () => {
    if (currentUser && currentUser.role === "btv") {
      sendBtvHeartbeat(false, true);
    } else if (currentUser) {
      sendUserPresenceHeartbeat({ force: true, isOnline: false, useKeepalive: true });
    }
  });
  window.addEventListener("beforeunload", () => {
    if (currentUser && currentUser.role === "btv") {
      sendBtvHeartbeat(false, true);
    } else if (currentUser) {
      sendUserPresenceHeartbeat({ force: true, isOnline: false, useKeepalive: true });
    }
  });
  setInterval(() => {
    if (isAdminView && document.visibilityState === "visible") {
      fetchCloudDb(false);
    }
  }, 10000);
})();
