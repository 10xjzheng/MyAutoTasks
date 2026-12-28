// 收集当前页面所有控件的函数
function collectAllElementsInfo() {
    logCollector.log("===== 开始收集当前页面所有控件 =====");
    
    try {
        // 使用控件选择器获取所有控件
        var allElements = selector().find();
        logCollector.log("总共找到 " + allElements.length + " 个控件");
        
        // 遍历并记录每个控件的信息
        for(let i = 0; i < allElements.length; i++) {
            let element = allElements[i];
            let elementInfo = "-------- 控件 " + i + " --------\n";
            
            // 记录基本属性
            if(element.text()) elementInfo += "文本: " + element.text() + "\n";
            if(element.desc()) elementInfo += "描述: " + element.desc() + "\n";
            if(element.id()) elementInfo += "ID: " + element.id() + "\n";
            if(element.className()) elementInfo += "类名: " + element.className() + "\n";
            
            // 记录位置信息
            try {
                let b = element.bounds();
                elementInfo += "位置: [" + b.left + ", " + b.top + ", " + b.right + ", " + b.bottom + "]\n";
                elementInfo += "中心点: (" + b.centerX() + ", " + b.centerY() + ")\n";
            } catch (e) {
                elementInfo += "获取位置出错: " + e + "\n";
            }
            
            // 记录是否可点击、是否可滚动等状态
            elementInfo += "可点击: " + element.clickable() + "\n";
            elementInfo += "可滚动: " + element.scrollable() + "\n";
            elementInfo += "是否选中: " + element.selected() + "\n";
            elementInfo += "是否可见: " + element.visibleToUser() + "\n";
            
            // 添加到日志收集器
            logCollector.log(elementInfo);
        }
    } catch (e) {
        logCollector.log("收集控件信息时出错: " + e);
    }
    logCollector.log("===== 结束收集当前页面所有控件 =====");
}


auto.waitFor();
auto.setMode("fast");
setScreenMetrics(device.width,device.height);

// 创建日志收集器
var logCollector = {
    logs: [],
    serverUrl: "http://10.11.73.4:3000/log", // 本地服务器地址
    
    // 添加日志
    log: function(message) {
        // 使用东八区时间（+8小时）
        let date = new Date(new Date().getTime() + 8 * 60 * 60 * 1000);
        let timestamp = date.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
        let logEntry = timestamp + ": " + message;
        this.logs.push(logEntry);
        console.log(logEntry); // 同时在控制台显示，便于调试
    },
    
    // 上传日志到服务器
    uploadLogs: function() {
        console.log("准备上传日志...");
        try {
            if(this.logs.length == 0) {
                console.log("没有日志需要上传");
                return;
            }
            // 准备要发送的日志数据
            let logData = {
                logs: this.logs
            };
            
            // 发送HTTP请求
            let response = http.post(this.serverUrl,logData, {
                contentType: "application/json"
                });
            
            // 检查响应
            if (response.statusCode >= 200 && response.statusCode < 300) {
                console.log("日志上传成功！状态码: " + response.statusCode);
                // 清空已上传的日志
                this.logs = [];
            } else {
                console.log("日志上传失败！状态码: " + response.statusCode);
                console.log("响应内容: " + response.body.string());
            }
        } catch (e) {
            console.log("日志上传出错: " + e);
        }
    }
};
const TaskSign = '去签到';
const TaskAnswer = '去答题';
const TaskView = '去完成';
const TaskCollect = '去领取';
const TaskWalk = '去逛逛';
app.launchApp("淘宝");
sleep(1500);
try {
    let bbnc = desc('芭芭农场').findOne(10000);  
    if (bbnc) {
        let bounds = bbnc.bounds();
        var x = bounds.centerX();
        var y = bounds.centerY();
        click(x, y);
    } else {
        logCollector.log("未找到芭芭农场任务");
    }
    sleep(2000);
    let jfl = text('集肥料').findOne(10000);
    if (jfl) {
        let bounds =jfl.bounds();
        var x = bounds.centerX();
        var y = bounds.centerY();
        click(x, y);
    } else {
        logCollector.log("未找到集肥料");
    }
    sleep(2000);
    tasks = getAllTask();
    logCollector.log("任务列表: " + JSON.stringify(tasks));
    for (let i = 0; i < tasks.length; i++) {
        switch (tasks[i].taskType) {
            case TaskSign:
                signTask(tasks[i].taskBotton);
                break;
            case TaskAnswer:
                answerTaskTask(tasks[i].taskBotton);
                break;
            case TaskView:
                viewTask();
                break;
            case TaskCollect:
                collectTask();
                break;
            case TaskWalk:
                walkTask();
                break;
        }
        logCollector.log("完成任务: " + tasks[i].taskType);
        // 随机休眠1-3秒
        sleep(random(1000, 3000));
    }
} catch (e) {
    logCollector.log("芭芭农场任务出错: " + e);
}
// 上传收集的日志
logCollector.uploadLogs();


// 点击按钮
function taskBottonClick(taskBotton) {
    // 打印按钮详细信息
    logCollector.log("点击按钮: " + taskBotton.text());
    logCollector.log("按钮位置: " + taskBotton.bounds());
    logCollector.log("按钮类型: " + taskBotton.className());
    logCollector.log("按钮ID: " + taskBotton.id());
    logCollector.log("按钮描述: " + taskBotton.desc());
    logCollector.log("按钮文本: " + taskBotton.text());
    logCollector.log("按钮资源ID: " + taskBotton.resourceId());
    logCollector.log("按钮内容描述: " + taskBotton.contentDescription());
    
    let bounds = taskBotton.bounds();
    var x = bounds.centerX();
    var y = bounds.centerY();
    click(x, y);
}

// 答题
function answerTaskTask(taskBotton) {
    taskBottonClick(taskBotton);
    sleep(3000);
}

// 浏览任务
function viewTask() {

}

// 签到任务
function signTask(taskBotton) {
    taskBottonClick(taskBotton);
}

// 领肥料
function collectTask() {
    taskBottonClick(taskBotton);
}

// 获取所有任务
function getAllTask() {
    tasks = [];
    // 签到任务
    taskSignBotton = className("android.widget.Button").textContains(TaskSign).findOne();
    if (taskSignBotton) {
        tasks.push({'taskType':TaskSign,'taskBotton':taskSignBotton});
    }
    // 答题任务
    taskAnswerBotton = className("android.widget.Button").textContains(TaskAnswer).findOne();
    if (taskAnswerBotton) {
        tasks.push({'taskType':TaskAnswer,'taskBotton':taskAnswerBotton});
    }
    // 浏览任务
    taskViewBotton = className("android.widget.Button").textContains(TaskView).find();
    for (let i = 0; i < taskViewBotton.length; i++) {
        parentObj = taskViewBotton[i].parent();
        if (parentObj) {
            textViewObj = parentObj.findOne(textContains('浏览15秒得'));
            if (textViewObj) {
                tasks.push({'taskType':TaskView,'taskBotton':textViewObj});
            }
        }   
    }
    // 领肥料
    taskCollectBotton = className("android.widget.Button").textContains(TaskCollect).findOne();
    if (taskCollectBotton) {
        tasks.push({'taskType':TaskCollect,'taskBotton':taskCollectBotton});
    }
    // 去逛逛任务
    taskWalkBotton = className("android.widget.Button").textContains(TaskWalk).find();
    for (let i = 0; i < taskWalkBotton.length; i++) {
        parentObj = taskWalkBotton[i].parent();
        if (parentObj) {
            textWalkObj = parentObj.findOne(textContains('逛逛得'));
            if (textWalkObj) {
                tasks.push({'taskType':TaskWalk,'taskBotton':textWalkObj});
            }
        }   
    }
    return tasks;
}


// 创建日志收集器
var logCollector = {
    logs: [],
    serverUrl: "http://10.11.73.4:3000/log", // 本地服务器地址
    
    // 添加日志
    log: function(message) {
        // 使用东八区时间（+8小时）
        let date = new Date(new Date().getTime() + 8 * 60 * 60 * 1000);
        let timestamp = date.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
        let logEntry = timestamp + ": " + message;
        this.logs.push(logEntry);
        console.log(logEntry); // 同时在控制台显示，便于调试
    },
    
    // 上传日志到服务器
    uploadLogs: function() {
        console.log("准备上传日志...");
        try {
            if(this.logs.length == 0) {
                console.log("没有日志需要上传");
                return;
            }
            // 准备要发送的日志数据
            let logData = {
                logs: this.logs
            };
            
            // 发送HTTP请求
            let response = http.post(this.serverUrl,logData, {
                contentType: "application/json"
                });
            
            // 检查响应
            if (response.statusCode >= 200 && response.statusCode < 300) {
                console.log("日志上传成功！状态码: " + response.statusCode);
                // 清空已上传的日志
                this.logs = [];
            } else {
                console.log("日志上传失败！状态码: " + response.statusCode);
                console.log("响应内容: " + response.body.string());
            }
        } catch (e) {
            console.log("日志上传出错: " + e);
        }
    }
};